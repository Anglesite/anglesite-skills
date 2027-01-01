import { readFileSync } from "node:fs";
import { join, normalize, dirname, relative, sep, posix } from "node:path";
import { parse } from "@astrojs/compiler";
import { fileVersion } from "./file-version.mjs";
import { buildTemplateNodeIndex } from "./component-node-index.mjs";
import { ensureImport, parseImports, pruneImportIfUnused } from "./frontmatter-imports.mjs";
import { loadBlockManifest, indexManifestByName, BlockManifestError } from "./block-manifest.mjs";
import { findImportChain } from "./component-import-graph.mjs";

// `resolveAllSpans`/`SpanResolutionError`/`VOID_ELEMENTS`/`escapeAttr`/`importSpecifier`/
// `collectComponentTags` are exported (in addition to being used locally) so
// component-extract-edit.mjs — which needs the exact same "never trust node.span directly for a
// node's own boundary" span-resolution discipline to locate the extracted subtree, the same
// attribute-escaping and relative-import-specifier helpers `insert-node`'s component-import case
// uses, and the same component-tag walk `remove-node` uses for import pruning (extract-component
// uses it the other direction: carrying imports for component-kind descendants INTO the new
// file) — can reuse this module's single, carefully-tested implementation rather than a second,
// drift-prone copy.
//
// `scanTagOpen` is also exported so text-run-edit.mjs's `editText` resolver can find an
// element's TRUE opening-tag end (respecting quoted attribute values and brace-delimited
// attribute expressions, e.g. `<p title="a>b">`) instead of a naive `indexOf(">", ...)` that a
// stray `>` inside an attribute value would fool — same class of bug this function already
// solves for `findMatchingClose`/`findTagOpenFrom` above, reused rather than duplicated.

function refuse(reason, detail) {
  return { refused: true, reason, detail };
}

// Matches escapeAttr in create-content.mjs: escape "&" first (so it doesn't
// double-escape the entities this introduces), then escape '"' so the value
// can't break out of the double-quoted attribute it's interpolated into.
export function escapeAttr(s) {
  return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

export function validPath(relPath) {
  return typeof relPath === "string" && relPath.endsWith(".astro") && !normalize(relPath).startsWith("..") && !relPath.startsWith("/");
}

export async function loadFresh(projectRoot, relPath, baseVersion) {
  const absPath = join(projectRoot, relPath);
  let source;
  try {
    source = readFileSync(absPath, "utf-8");
  } catch (err) {
    return { error: refuse("read-failed", `read ${relPath}: ${err.message}`) };
  }
  if (fileVersion(source) !== baseVersion) {
    return { error: refuse("stale", `${relPath} changed since the model was fetched`) };
  }
  let ast;
  try {
    ({ ast } = await parse(source, { position: true }));
  } catch (err) {
    return { error: refuse("parse-failed", `parse ${relPath}: ${err.message}`) };
  }
  const { byId, rootId } = buildTemplateNodeIndex(ast, source);
  return { source, ast, byId, rootId };
}

export async function resolveComponentStructure(projectRoot, edit) {
  const { component } = edit;
  if (!component || typeof component !== "object") {
    return refuse("invalid-input", "component payload is required for this op");
  }
  const { path: relPath, baseVersion } = component;
  if (!validPath(relPath)) {
    return refuse("invalid-input", `not a project-relative .astro path: ${relPath}`);
  }

  const loaded = await loadFresh(projectRoot, relPath, baseVersion);
  if (loaded.error) return loaded.error;
  const { source, byId, rootId } = loaded;

  switch (edit.op) {
    case "set-attr":
    case "setProp":
      return applySetAttr(relPath, source, byId, component);
    case "remove-node":
    case "deleteBlock":
      return applyRemoveNode(relPath, source, byId, rootId, component);
    case "insert-node":
    case "insertBlock": {
      let effectiveComponent = component;
      if (component.manifestBlock) {
        let manifest;
        try {
          manifest = loadBlockManifest(projectRoot);
        } catch (err) {
          if (!(err instanceof BlockManifestError)) throw err;
          return refuse(err.reason, err.message);
        }
        const entry = indexManifestByName(manifest).get(component.manifestBlock);
        if (!entry) return refuse("no-match", `no block named "${component.manifestBlock}" in blocks.manifest.json`);
        effectiveComponent = {
          ...component,
          node: { kind: "component", tag: entry.export, componentPath: entry.path, slotName: component.node?.slotName },
        };
      }
      const result = applyInsertNode(relPath, source, byId, rootId, effectiveComponent);
      if (result.refused) return result;
      const nesting = nestingChain(projectRoot, relPath, effectiveComponent.node);
      if (nesting) {
        return refuse(
          "nests-itself",
          `inserting this would put ${relPath} inside itself: ${[relPath, ...nesting].join(" → ")}`
        );
      }
      const { __insertAt, __final, ...rest } = result;
      const inverse = await computeInsertInverse(relPath, __final, __insertAt);
      if (!inverse) {
        // `raw`-kind markup is caller-supplied and otherwise unvalidated beyond `typeof ===
        // "string"` (componentEditSchema) — computeInsertInverse re-parses the FINAL post-insert
        // source and only returns non-null when it finds a single well-formed node whose span
        // starts exactly at the insertion offset. A null result for a raw insert means the
        // caller's markup did NOT parse as one clean node there (e.g. unbalanced tags), so refuse
        // the whole op rather than leave a written-but-unparseable file with no way to undo it.
        // Non-raw kinds build markup this module controls itself, so a null inverse there means
        // the fresh re-parse's span resolution merely failed for some other reason (see the
        // shared handling below) — don't broaden this specific reason to them.
        if (effectiveComponent.node?.kind === "raw") {
          return refuse("invalid-input", "raw markup did not resolve to a single well-formed node at the insertion point — refusing rather than writing unparseable markup");
        }
        return refuse("internal-error", "could not compute insertBlock's inverse (span resolution failed on the post-insert re-parse) — refusing rather than applying an edit with no undo");
      }
      return { ...rest, inverse };
    }
    case "move-node":
    case "moveBlock":
      return await applyMoveNode(relPath, source, byId, rootId, component);
    case "duplicateBlock": {
      const result = applyDuplicateNode(relPath, source, byId, rootId, component);
      if (result.refused) return result;
      const { __insertAt, __final, ...rest } = result;
      const inverse = await computeInsertInverse(relPath, __final, __insertAt);
      if (!inverse) {
        return refuse("internal-error", "could not compute duplicateBlock's inverse (span resolution failed on the post-duplicate re-parse) — refusing rather than applying an edit with no undo");
      }
      return { ...rest, inverse };
    }
    default:
      return refuse("invalid-input", `unsupported component-structure op: ${edit.op}`);
  }
}

function applySetAttr(file, source, byId, component) {
  const { nodeId, name, value } = component;
  if (typeof nodeId !== "string" || typeof name !== "string") {
    return refuse("invalid-input", "set-attr requires component.nodeId and component.name");
  }
  const node = byId.get(nodeId);
  if (!node || node.span[0] == null || node.span[1] == null) {
    return refuse("no-match", "no node found at the given id — the file may have changed");
  }
  // Only element/component/slot nodes are tag-shaped (`<tag ...>`); text and shorthand
  // fragments have no attribute list to search or insert into, and expression nodes'
  // spans are unreliable even via line/column (see resolveAllSpans' file-level comment).
  // Trusting node.span/node.attrs for any other kind would splice attribute syntax into
  // running text or an unreliable expression span instead of refusing.
  if (node.kind !== "element" && node.kind !== "component" && node.kind !== "slot") {
    return refuse("invalid-input", `set-attr requires a tag-shaped node (element/component/slot), got kind=${node.kind}`);
  }
  const existing = node.attrs.find((a) => a.name === name);
  const lastAttr = node.attrs[node.attrs.length - 1];
  if ((existing ?? lastAttr)?.span[0] === null) {
    return refuse("no-match", "could not find where the attribute ends in the source — refusing rather than writing into it");
  }
  // Inverse restores the pre-edit value: whatever setProp is about to overwrite/remove, or
  // `null` (meaning "remove it") when the attribute didn't exist before this edit at all.
  const inverse = { op: "setProp", component: { path: file, nodeId, name, value: existing ? existing.value : null } };

  if (value === null || value === undefined) {
    if (!existing) return refuse("no-match", `node has no attribute "${name}" to remove`);
    // Mirrors applyRemoveStyleProperty in component-style-edit.mjs: trim leading horizontal
    // whitespace back to (but not past) a preceding newline, then also swallow that one
    // newline, so removing an attribute on a one-per-line-formatted tag doesn't leave a
    // blank/trailing-whitespace line behind. On a single-line tag this just trims back to
    // the previous token (tag name or prior attribute), same as before.
    let start = existing.span[0];
    while (start > 0 && (source[start - 1] === " " || source[start - 1] === "\t")) start--;
    if (start > 0 && source[start - 1] === "\n") start--;
    return { file, range: { start, end: existing.span[1] }, replacement: "", inverse };
  }

  if (existing) {
    return { file, range: { start: existing.span[0], end: existing.span[1] }, replacement: `${name}="${escapeAttr(value)}"`, inverse };
  }
  // Insert right after the opening tag name / last attribute — i.e. at the end of the node's
  // own attribute list. `node.span[0]` is the start of `<tag`; the tag-name end is the offset
  // right before the first attribute (or before `>`/`/>` if there are none). Reuse the last
  // attribute's end when present; otherwise fall back to just after the tag name.
  const insertAt = lastAttr ? lastAttr.span[1] : node.span[0] + 1 + (node.tag?.length ?? 0);
  return { file, range: { start: insertAt, end: insertAt }, replacement: ` ${name}="${escapeAttr(value)}"`, inverse };
}

// @astrojs/compiler (4.0.0) reports CORRUPTED source positions for ANY node kind —
// element/component/fragment/slot as well as "expression" — whenever astral-plane
// Unicode (e.g. an emoji) appears anywhere in the source BEFORE that node. The
// corruption is not a fixed/predictable delta, so `position.start/end.offset` cannot be
// trusted, patched, or scanned-forward-from for ANY node kind. Root-causing the
// compiler's offset math is out of scope here; instead, remove-node NEVER consults
// `node.span`/`position.offset` to locate a removal boundary.
//
// A first fix (see git history) re-derived each node's span by finding the k-th
// DOCUMENT-WIDE occurrence of its `(kind, tag)` marker, where k was the node's ordinal
// among its TRUE parent's children. That broke whenever an EARLIER sibling contained a
// nested descendant of the same `(kind, tag)` — e.g. `<div><div>Inner</div></div>
// <div>Target</div>`: removing the second top-level `<div>` instead silently removed
// "Inner", because document-wide occurrence counting doesn't respect nesting depth (the
// 2nd `<div>` textually is nested one level inside the FIRST top-level div, not a
// sibling of "Target" at all). Same bug for expressions.
//
// `resolveAllSpans` replaces that ordinal search with a monotonic-cursor parallel walk:
// it walks `byId` in the SAME depth-first order the AST was built in (that order is
// already correct — @astrojs/compiler gets tree STRUCTURE right; only its byte OFFSETS
// are corrupted), advancing a single cursor through `source` in lockstep. The cursor
// only ever moves forward and always fully consumes a node's entire extent (including
// all its descendants) before searching for the NEXT sibling, so a later sibling's
// search can never accidentally match something nested inside an earlier sibling — by
// the time that search runs, the cursor has already passed the entire earlier subtree.
// No occurrence counting is needed at all: each sibling is simply "the next occurrence
// of this marker from here."
//
// Searches run over `maskOpaqueZones(source)` (frontmatter/`<style>`/`<script>`/HTML
// comments blanked to same-length spaces) so stray `<`, `>`, `{`, `}` in those
// regions — none of which are represented in `byId` — can't produce false matches;
// spans returned still index into the real `source` (masking preserves length/offsets),
// and blanking the frontmatter also means the cursor can simply start at 0.
//
// LIMITATIONS (a deliberate, documented simplification — not a general HTML/JSX parser;
// remove-node refuses with "no-match" (via `SpanResolutionError`) rather than guessing
// when the walk can't find a node's marker, so failure is safe even where these limits
// are hit):
//   - An expression's own nested JSX children (e.g. the `<li>{i}</li>` inside
//     `{items.map((i) => (<li>{i}</li>))}`) are consumed as part of the outer
//     expression's span (matching the existing "remove as a single opaque unit"
//     requirement) — their own spans are still resolved (for reusability by future
//     callers like move-node) but bounded to fall strictly inside the outer expression.
//   - Shorthand `<>...</>` fragments (kind "fragment" with no tag name — true of both
//     the synthetic document root and any real `<>...</>` in the template) have no
//     lexical tag to search for and are refused outright, as is "text" kind (which is
//     also never spanned — a text node's `.text` is a truncated preview, not reliably
//     re-locatable, and nothing needs its exact span).

function maskOpaqueZones(source) {
  const maskRange = (str, start, end) => str.slice(0, start) + " ".repeat(end - start) + str.slice(end);
  let masked = source;
  const fm = source.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (fm) masked = maskRange(masked, fm.index, fm.index + fm[0].length);
  masked = masked.replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, (m) => " ".repeat(m.length));
  masked = masked.replace(/<!--[\s\S]*?-->/g, (m) => " ".repeat(m.length));
  return masked;
}

function isWordChar(ch) {
  return !!ch && /[a-zA-Z0-9:_.-]/.test(ch);
}

function skipQuoted(s, pos, quoteChar) {
  let j = pos + 1;
  while (j < s.length) {
    if (s[j] === "\\") {
      j += 2;
      continue;
    }
    if (s[j] === quoteChar) return j + 1;
    j++;
  }
  return s.length;
}

// End (exclusive) of the brace-delimited block starting at `start` (s[start] === "{"),
// honoring nested braces and quoted/template-literal strings. Returns -1 if unterminated.
function scanBraceBlock(s, start) {
  let depth = 0;
  let j = start;
  while (j < s.length) {
    const ch = s[j];
    if (ch === '"' || ch === "'" || ch === "`") {
      j = skipQuoted(s, j, ch);
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return -1;
}

// End (exclusive) of a tag's own opening `<...>` starting at `start` (s[start] === "<"),
// honoring quoted attribute values and brace-delimited attribute expressions so a stray
// `>` inside either doesn't prematurely close the tag. Returns null if unterminated.
export function scanTagOpen(s, start) {
  let j = start + 1;
  while (j < s.length) {
    const ch = s[j];
    if (ch === '"' || ch === "'" || ch === "`") {
      j = skipQuoted(s, j, ch);
      continue;
    }
    if (ch === "{") {
      const end = scanBraceBlock(s, j);
      if (end === -1) return null;
      j = end;
      continue;
    }
    if (ch === ">") return { end: j + 1, selfClosing: s[j - 1] === "/" };
    j++;
  }
  return null;
}

/** The attributes of the opening tag at `start`, as `{ name, text }` with `text` exactly as the
 *  source has it (`class="a"`, `{...rest}`, `open`). Null when the tag has no end. */
export function scanAttributes(s, start) {
  const tag = scanTagOpen(s, start);
  if (!tag) return null;
  const end = tag.end - (tag.selfClosing ? 2 : 1);
  let j = start + 1;
  while (isWordChar(s[j])) j++;
  const attributes = [];
  while (j < end) {
    if (/\s/.test(s[j])) {
      j++;
      continue;
    }
    const from = j;
    while (j < end && !/\s/.test(s[j])) {
      if (s[j] === '"' || s[j] === "'" || s[j] === "`") j = skipQuoted(s, j, s[j]);
      else if (s[j] === "{") j = scanBraceBlock(s, j);
      else j++;
    }
    const text = s.slice(from, j);
    attributes.push({ name: text.split("=", 1)[0], text });
  }
  return attributes;
}

// If `s[i]` starts a tag (open or close), returns { closing, name, afterName }; else null.
function readTagOpenerAt(s, i) {
  if (s[i] !== "<") return null;
  const closing = s[i + 1] === "/";
  const nameStart = closing ? i + 2 : i + 1;
  let j = nameStart;
  while (isWordChar(s[j])) j++;
  const name = s.slice(nameStart, j);
  if (!name) return null;
  return { closing, name, afterName: j };
}

// From just after a non-self-closing open tag's `<tagName ...>`, scans forward
// depth-counting nested same-name tags to find the true matching `</tagName>`. Returns
// the offset just past that close tag, or -1 if unterminated.
function findMatchingClose(masked, tagName, from) {
  let depth = 1;
  let i = from;
  const n = masked.length;
  while (i < n) {
    const opener = readTagOpenerAt(masked, i);
    if (!opener) {
      i++;
      continue;
    }
    if (opener.name !== tagName) {
      if (opener.closing) {
        const gt = masked.indexOf(">", opener.afterName);
        i = gt === -1 ? n : gt + 1;
      } else {
        const tagInfo = scanTagOpen(masked, i);
        if (!tagInfo) return -1;
        i = tagInfo.end;
      }
      continue;
    }
    if (opener.closing) {
      depth--;
      const gt = masked.indexOf(">", opener.afterName);
      const closeEnd = gt === -1 ? n : gt + 1;
      if (depth === 0) return closeEnd;
      i = closeEnd;
    } else {
      const tagInfo = scanTagOpen(masked, i);
      if (!tagInfo) return -1;
      if (!tagInfo.selfClosing) depth++;
      i = tagInfo.end;
    }
  }
  return -1;
}

// Forward search from `from` for the next OPEN `<tagName ...>` (or self-closing
// `<tagName ... />`) occurrence in `masked` — i.e. "the next occurrence of this marker
// from here," not a k-th-occurrence count. Skips over any other tag (open or close)
// encountered along the way, respecting quoted attribute values and brace-delimited
// attribute expressions (via `scanTagOpen`) so a stray `<`/`>` inside either can't
// terminate the skip early. Returns the index of the opening `<`, or -1 if not found.
function findTagOpenFrom(masked, tagName, from) {
  let i = from;
  const n = masked.length;
  while (i < n) {
    const opener = readTagOpenerAt(masked, i);
    if (!opener) {
      i++;
      continue;
    }
    if (opener.closing) {
      const gt = masked.indexOf(">", opener.afterName);
      i = gt === -1 ? n : gt + 1;
      continue;
    }
    if (opener.name === tagName) return i;
    const tagInfo = scanTagOpen(masked, i);
    if (!tagInfo) return -1;
    i = tagInfo.end;
  }
  return -1;
}

// Thrown by `resolveAllSpans` when a node's lexical marker can't be found from the
// current cursor position. Callers must catch this and refuse the op (fail closed)
// rather than guess — see the file-level comment above for why offsets can't be trusted.
export class SpanResolutionError extends Error {
  constructor(nodeId) {
    super(`could not lexically locate node ${nodeId}`);
    this.nodeId = nodeId;
  }
}

// HTML void elements: never have a closing tag, self-closing or not — same terminal
// handling as an explicit self-closing tag (<img />). https://html.spec.whatwg.org/#void-elements
export const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

// Reconstructs correct byte spans for every element/component/slot/fragment/expression
// node in `byId` in one full depth-first walk, in lockstep with a monotonically
// advancing cursor through `source` (see the file-level comment above for why this
// replaces the old per-node k-th-occurrence search). Returns a Map<nodeId, [start, end]>
// (only for kinds this function can resolve — text nodes and tagless fragments are
// never spanned); throws `SpanResolutionError` if a node's marker can't be located.
export function resolveAllSpans(byId, rootId, source) {
  const masked = maskOpaqueZones(source);
  const spans = new Map();
  let cursor = 0;

  function consumeChildren(childIds, boundEnd) {
    for (const childId of childIds) consume(childId, boundEnd);
  }

  // `boundEnd`, when non-null, is the exclusive upper bound a node's own marker must be
  // found before — used to keep an expression's nested JSX children from resolving past
  // that expression's own closing brace.
  function consume(nodeId, boundEnd) {
    const node = byId.get(nodeId);
    if (!node || node.kind === "text") return; // no span needed; cursor untouched

    if (node.kind === "expression") {
      const openIdx = masked.indexOf("{", cursor);
      if (openIdx === -1 || (boundEnd != null && openIdx >= boundEnd)) throw new SpanResolutionError(nodeId);
      const closeEnd = scanBraceBlock(masked, openIdx); // exclusive end, one past the matching "}"
      if (closeEnd === -1) throw new SpanResolutionError(nodeId);
      spans.set(nodeId, [openIdx, closeEnd]);
      cursor = openIdx + 1;
      consumeChildren(node.childIds, closeEnd - 1);
      cursor = closeEnd;
      return;
    }

    // element / component / slot / fragment — all tag-shaped, keyed by node.tag. A
    // shorthand `<>...</>` fragment (kind "fragment" with no tag name, true of both the
    // synthetic document root and any real `<>...</>` in the template) has no lexical
    // marker to search for — refuse rather than guess.
    if (!node.tag) throw new SpanResolutionError(nodeId);
    const openIdx = findTagOpenFrom(masked, node.tag, cursor);
    if (openIdx === -1 || (boundEnd != null && openIdx >= boundEnd)) throw new SpanResolutionError(nodeId);
    const tagInfo = scanTagOpen(masked, openIdx);
    if (!tagInfo) throw new SpanResolutionError(nodeId);
    // Void elements (<img>, <br>, etc.) never have a closing tag — treat them as
    // terminal at their own opening tag's end, same as an explicit self-closing tag,
    // regardless of what the model reports for childIds. Checked before the close-tag
    // search below so a bare `<img src="x">` never triggers a `</img>` lookup.
    if (tagInfo.selfClosing || VOID_ELEMENTS.has(node.tag)) {
      spans.set(nodeId, [openIdx, tagInfo.end]);
      cursor = tagInfo.end;
      return;
    }
    if (node.childIds.length === 0) {
      // Childless in the model (no element/component/expression/non-blank-text child)
      // but not self-closing — e.g. `<p></p>` or `<div>   </div>`. Still has a real
      // close tag; find it directly from just past the open tag.
      const closeEnd = findMatchingClose(masked, node.tag, tagInfo.end);
      if (closeEnd === -1) throw new SpanResolutionError(nodeId);
      spans.set(nodeId, [openIdx, closeEnd]);
      cursor = closeEnd;
      return;
    }
    cursor = tagInfo.end;
    consumeChildren(node.childIds, null);
    const closeEnd = findMatchingClose(masked, node.tag, cursor);
    if (closeEnd === -1) throw new SpanResolutionError(nodeId);
    spans.set(nodeId, [openIdx, closeEnd]);
    cursor = closeEnd;
  }

  consumeChildren(byId.get(rootId).childIds, null);
  return spans;
}

// Exclusive offset in `source` immediately after the frontmatter's closing `---` AND its
// own mandatory newline — the earliest position template content may start. Returns 0 when
// there's no frontmatter. remove-node/move-node's leading-whitespace trim (below) must never
// cross back past this boundary: doing so would delete the delimiter's own newline, gluing
// the closing `---` directly onto whatever follows once trimmed away (`---<div`), which
// @astrojs/compiler silently misparses as frontmatter-adjacent text instead of an element.
function frontmatterBodyEnd(source) {
  const fm = source.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!fm) return 0;
  const afterDashes = fm.index + fm[0].length;
  const trailingNewline = source.slice(afterDashes).match(/^\r?\n/);
  return trailingNewline ? afterDashes + trailingNewline[0].length : afterDashes;
}

// A node's own source text and the component imports it needs, as a `{kind: "raw", markup,
// imports?}` node spec an insertBlock can replay — shared by remove-node's inverse and the
// `get_node_source` read tool (#2316 Copy), so a copied node and a cut node paste the same way.
// `imports` is omitted when there are none, so a plain element keeps the exact `{kind, markup}`
// shape. Returns `{ span, rawNode }`, or a refusal when the span can't be re-located lexically.
function rawNodeSource(file, source, byId, rootId, nodeId) {
  let spans;
  try {
    spans = resolveAllSpans(byId, rootId, source);
  } catch (err) {
    if (!(err instanceof SpanResolutionError)) throw err;
    return refuse(
      "no-match",
      "could not lexically re-locate the node's true source span without trusting compiler offsets — refusing rather than risking corruption"
    );
  }
  const span = spans.get(nodeId);
  if (!span) {
    return refuse(
      "no-match",
      "could not lexically re-locate the node's true source span without trusting compiler offsets — refusing rather than risking corruption"
    );
  }
  const rawNode = { kind: "raw", markup: source.slice(span[0], span[1]) };
  const imports = importsForComponents(file, source, collectComponentTags(byId, nodeId));
  if (imports.length > 0) rawNode.imports = imports;
  return { span, rawNode };
}

/**
 * `get_node_source` (#2316): one template node's own markup and the component imports it needs,
 * without changing the file — what the app's Copy puts on the pasteboard, in the same shape a
 * Cut takes from remove-node's inverse. `baseVersion` is required: node ids are positional, so
 * it is what proves `nodeId` still names the node the caller means.
 * Returns `{ path, nodeId, version, markup, imports? }`, or a refusal (`{refused, reason, detail}`).
 */
export async function readNodeSource(projectRoot, { path: relPath, nodeId, baseVersion } = {}) {
  if (!validPath(relPath)) {
    return refuse("invalid-input", `not a project-relative .astro path: ${relPath}`);
  }
  if (typeof nodeId !== "string") return refuse("invalid-input", "nodeId is required");
  if (typeof baseVersion !== "string") return refuse("invalid-input", "baseVersion is required");
  const loaded = await loadFresh(projectRoot, relPath, baseVersion);
  if (loaded.error) return loaded.error;
  const { source, byId, rootId } = loaded;
  const node = byId.get(nodeId);
  if (!node) return refuse("no-match", "no node found at the given id — the file may have changed");
  if (node.parentId === null) return refuse("invalid-input", "the root has no markup of its own to copy");
  const found = rawNodeSource(relPath, source, byId, rootId, nodeId);
  if (found.refused) return found;
  const result = { path: relPath, nodeId, version: baseVersion, markup: found.rawNode.markup };
  if (found.rawNode.imports) result.imports = found.rawNode.imports;
  return result;
}

function applyRemoveNode(file, source, byId, rootId, component) {
  const { nodeId } = component;
  if (typeof nodeId !== "string") {
    return refuse("invalid-input", "remove-node requires component.nodeId");
  }
  const node = byId.get(nodeId);
  if (!node) return refuse("no-match", "no node found at the given id — the file may have changed");
  if (node.parentId === null) return refuse("invalid-input", "cannot remove the component's root");

  const found = rawNodeSource(file, source, byId, rootId, nodeId);
  if (found.refused) return found;
  const { span, rawNode } = found;

  const parent = byId.get(node.parentId);
  const removedIndex = parent.childIds.indexOf(nodeId);
  // deleteBlock's inverse carries the removed subtree's component imports (`node.imports`,
  // #2316), and a raw insert re-adds them, so undoing the delete of a component's last usage
  // restores its import too.
  //
  // Whitespace fidelity (#2362): `inverse.component.node.markup` below is the node's OWN text
  // (`span[0]`..`span[1]`), not the newline + indentation the trim below strips. Replaying it
  // still restores the original bytes on one-per-line markup, because insertBlock lays a node
  // out to match its siblings (`layoutInsert`): own line, same indentation, or one step deeper
  // in a now-childless parent. Inline markup restores byte-for-byte too. What is NOT restored is
  // layout the siblings don't show, e.g. a blank line above the removed node.
  //
  // The removed subtree's component imports ride along on `rawNode` (#2316, see
  // `rawNodeSource`), so replaying it — an undo, or the app pasting a cut block, possibly into
  // another page — can put back an import the prune below is about to delete.
  const removedComponentNames = collectComponentTags(byId, nodeId);
  const inverse = {
    op: "insertBlock",
    component: { path: file, parentId: node.parentId, index: removedIndex, node: rawNode },
  };

  // Trim a single leading run of horizontal whitespace back to (but not past) a preceding
  // newline, then swallow that newline too — mirrors remove-style-property's cleanup so
  // removing a node doesn't leave a blank line in its place. Clamped to never cross back
  // into the frontmatter delimiter's own newline (see frontmatterBodyEnd). This trimmed
  // whitespace is not in `inverse`; insertBlock's `layoutInsert` re-creates it on replay
  // (see the comment above `inverse`).
  let start = span[0];
  while (start > 0 && (source[start - 1] === " " || source[start - 1] === "\t")) start--;
  if (start > 0 && source[start - 1] === "\n") start--;
  start = Math.max(start, frontmatterBodyEnd(source));

  const withoutNode = source.slice(0, start) + source.slice(span[1]);

  // Prune now-unused component imports. Only meaningful for `component`-kind nodes (and any
  // component-kind descendants the removed subtree also carried away); walk the removed
  // subtree collecting component tag names, then check each against the frontmatter's import
  // list against the POST-removal template text.
  if (removedComponentNames.length === 0) {
    return { file, range: { start: 0, end: source.length }, replacement: withoutNode, inverse };
  }

  const fmMatch = withoutNode.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!fmMatch) {
    return { file, range: { start: 0, end: source.length }, replacement: withoutNode, inverse };
  }
  const [whole, open, fmBody, close] = fmMatch;
  const fmStart = fmMatch.index;
  const fmBodyStart = fmStart + open.length;
  let newFmBody = fmBody;
  for (const name of removedComponentNames) {
    newFmBody = pruneImportIfUnused(newFmBody, withoutNode.slice(fmStart + whole.length), name).source;
  }
  const rewritten = withoutNode.slice(0, fmBodyStart) + newFmBody + withoutNode.slice(fmBodyStart + fmBody.length);
  return { file, range: { start: 0, end: source.length }, replacement: rewritten, inverse };
}

// duplicateBlock: copies a node's whole subtree (children, text, attributes, expressions) by
// splicing its exact source text in again right after it, as its next sibling. The host's
// block editor can't do this with insertBlock: it only knows the node's tag and props, not the
// source markup of its descendants. No frontmatter change is needed — the copy lives in the
// same file as the original, so every component it uses is already imported there.
//
// Same span discipline as remove-node/insert-node: the node's boundary comes only from
// `resolveAllSpans`, never from `node.span`. The copy also gets the original's leading line
// break + indentation (when the original starts its own line), so a duplicate in an indented
// block lands on its own, equally indented line. `__insertAt` points at the copy's own first
// character (after that whitespace) so computeInsertInverse finds the new node there.
function applyDuplicateNode(file, source, byId, rootId, component) {
  const { nodeId } = component;
  if (typeof nodeId !== "string") {
    return refuse("invalid-input", "duplicateBlock requires component.nodeId");
  }
  const node = byId.get(nodeId);
  if (!node) return refuse("no-match", "no node found at the given id — the file may have changed");
  if (node.parentId === null) return refuse("invalid-input", "cannot duplicate the component's root");
  if (node.kind !== "element" && node.kind !== "component" && node.kind !== "slot") {
    return refuse("invalid-input", `duplicateBlock requires a tag-shaped node (element/component/slot), got kind=${node.kind}`);
  }

  let spans;
  try {
    spans = resolveAllSpans(byId, rootId, source);
  } catch (err) {
    if (!(err instanceof SpanResolutionError)) throw err;
    return refuse(
      "no-match",
      "could not lexically re-locate the node's true source span without trusting compiler offsets — refusing rather than risking corruption"
    );
  }
  const span = spans.get(nodeId);
  if (!span) {
    return refuse(
      "no-match",
      "could not lexically re-locate the node's true source span without trusting compiler offsets — refusing rather than risking corruption"
    );
  }

  let indentStart = span[0];
  while (indentStart > 0 && (source[indentStart - 1] === " " || source[indentStart - 1] === "\t")) indentStart--;
  const startsOwnLine = indentStart > 0 && source[indentStart - 1] === "\n";
  const separator = startsOwnLine ? "\n" + source.slice(indentStart, span[0]) : "";

  const insertAt = span[1];
  const copy = separator + source.slice(span[0], span[1]);
  const withCopy = source.slice(0, insertAt) + copy + source.slice(insertAt);
  return {
    file,
    range: { start: 0, end: source.length },
    replacement: withCopy,
    __insertAt: insertAt + separator.length,
    __final: withCopy,
  };
}

export function collectComponentTags(byId, nodeId) {
  const names = [];
  function walk(id) {
    const n = byId.get(id);
    if (!n) return;
    if (n.kind === "component" && n.tag) names.push(n.tag);
    for (const c of n.childIds) walk(c);
  }
  walk(nodeId);
  return names;
}

function buildMarkup(nodeSpec) {
  if (nodeSpec.kind === "raw") return nodeSpec.markup;
  if (nodeSpec.kind === "slot") {
    return nodeSpec.slotName ? `<slot name="${escapeAttr(nodeSpec.slotName)}" />` : `<slot />`;
  }
  if (nodeSpec.kind === "component") {
    return `<${nodeSpec.tag} />`;
  }
  // `<img></img>` isn't valid HTML.
  if (VOID_ELEMENTS.has(nodeSpec.tag)) return `<${nodeSpec.tag} />`;
  return `<${nodeSpec.tag}></${nodeSpec.tag}>`;
}

/** Relative import specifier from the target component's own directory to the component
 *  being inserted, Astro-style (keeps the .astro extension, always POSIX-separated, always
 *  prefixed with ./ or ../ so it never gets mistaken for a bare-specifier package import). */
export function importSpecifier(targetRelPath, componentRelPath) {
  const rel = relative(dirname(targetRelPath), componentRelPath).split(sep).join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

// Offset just inside `parent`'s content when it currently has no (resolvable) children to
// anchor on — i.e. "right after the opening tag" for a real element/component/slot, or
// "end of file" for the synthetic fragment root (which has no lexical open/close tag of
// its own to anchor on). Returns null when a safe insertion point can't be determined
// (parent's own span wasn't resolved, or it turns out to be self-closing/void and
// therefore has no content region to insert into at all).
function childlessInsertionPoint(parent, rootId, spans, source) {
  if (parent.id === rootId) return source.length;
  const parentSpan = spans.get(parent.id);
  if (!parentSpan) return null;
  const wholeText = source.slice(parentSpan[0], parentSpan[1]);
  if (wholeText.endsWith("/>") || VOID_ELEMENTS.has(parent.tag)) return null; // no closing tag to insert before
  const closeTag = `</${parent.tag}>`;
  const candidate = parentSpan[1] - closeTag.length;
  return source.slice(candidate, parentSpan[1]) === closeTag ? candidate : parentSpan[1];
}

// Resolves the character offset in `source` at which to insert new content as a child of
// `parent` at position `index` (clamped to the child count). Shared by insert-node (new
// content, nothing excluded) and move-node (destination side; excludes the node being
// moved from the sibling list, since it may already be a child of `parent` when reordering
// in place).
//
// Picks the nearest RESOLVABLE sibling as its anchor, since text-kind children (and any
// node `resolveAllSpans` couldn't resolve) have no entry in `spans`:
//   - Appending (clampedIndex === children.length): the nearest resolvable sibling
//     searching BACKWARD from the end, anchored at its span END.
//   - Inserting before children[clampedIndex]: the nearest resolvable sibling searching
//     FORWARD from that index, anchored at its span START (so the new node lands
//     immediately before it); if none found forward, falls back to searching BACKWARD for
//     the nearest resolvable PRECEDING sibling's span END instead. If no child in the list
//     is resolvable at all, falls back to the childless-parent case.
//
// Returns null when no insertion point could be resolved.
export function resolveInsertionOffset(byId, rootId, spans, source, parent, index, excludeChildId) {
  return resolveInsertionPoint(byId, rootId, spans, source, parent, index, excludeChildId)?.at ?? null;
}

// Same resolution as `resolveInsertionOffset`, plus which edge of which sibling the offset is
// anchored to, so `layoutInsert` can match the siblings' line layout (#2362). `edge` is "after"
// (appended after `anchorStart`'s sibling, at its span end), "before" (at the sibling's span
// start) or "childless" (no resolvable sibling). Returns null when no point resolves.
function resolveInsertionPoint(byId, rootId, spans, source, parent, index, excludeChildId) {
  const children = parent.childIds.filter((id) => id !== excludeChildId).map((id) => byId.get(id));
  const childless = () => {
    const at = childlessInsertionPoint(parent, rootId, spans, source);
    if (at == null) return null;
    const grandparent = parent.parentId == null ? null : byId.get(parent.parentId);
    return {
      at,
      edge: "childless",
      anchorStart: null,
      parentStart: parent.id === rootId ? null : spans.get(parent.id)?.[0] ?? null,
      grandparentStart: grandparent && grandparent.id !== rootId ? spans.get(grandparent.id)?.[0] ?? null : null,
    };
  };
  if (children.length === 0) return childless();
  const clampedIndex = Math.max(0, Math.min(index, children.length));
  if (clampedIndex === children.length) {
    for (let i = children.length - 1; i >= 0; i--) {
      const span = spans.get(children[i].id);
      if (span) return { at: span[1], edge: "after", anchorStart: span[0] };
    }
  } else {
    for (let i = clampedIndex; i < children.length; i++) {
      const span = spans.get(children[i].id);
      if (span) return { at: span[0], edge: "before", anchorStart: span[0] };
    }
    for (let i = clampedIndex - 1; i >= 0; i--) {
      const span = spans.get(children[i].id);
      if (span) return { at: span[1], edge: "after", anchorStart: span[0] };
    }
  }
  return childless();
}

// The indentation in front of `offset` when only spaces/tabs separate it from a preceding
// newline — i.e. the thing at `offset` starts its own line. `null` otherwise (inline layout, or
// the very start of the file).
export function ownLineIndent(source, offset) {
  let i = offset;
  while (i > 0 && (source[i - 1] === " " || source[i - 1] === "\t")) i--;
  return i > 0 && source[i - 1] === "\n" ? source.slice(i, offset) : null;
}

// Wraps `markup` for insertion at `point` so it follows the parent's existing layout (#2362):
// when the anchor sibling sits on its own line, the new node gets its own line at the same
// indentation; a childless parent whose open and close tags each start their own line gets
// the child on its own line one step deeper; inline layouts stay inline. `offset` is where the
// node's own markup starts inside `text`; `at`, when present, overrides `point.at` as the place
// to insert `text`.
//
// The wrapping is exactly what remove-node's leading-whitespace trim strips back out, so an
// insert's deleteBlock inverse — and a delete's raw insertBlock inverse — now restore the
// original bytes on one-per-line markup, closing most of the whitespace-fidelity gap
// documented in applyRemoveNode/applyMoveNode.
function layoutInsert(source, point, markup) {
  if (point.edge === "after") {
    const indent = ownLineIndent(source, point.anchorStart);
    if (indent !== null) return { text: `\n${indent}${markup}`, offset: 1 + indent.length };
  } else if (point.edge === "before") {
    const indent = ownLineIndent(source, point.anchorStart);
    if (indent !== null) return { text: `${markup}\n${indent}`, offset: 0 };
  } else if (point.edge === "childless" && point.parentStart != null) {
    // A childless parent whose open and close tags each start their own line: the child goes
    // on its own line between them, one indentation step deeper. The step is the parent's
    // own step from ITS parent (two spaces when that can't be told), e.g. `<main>` at 0 and
    // `<section>` at 2 put the section's child at 4.
    const closeIndent = ownLineIndent(source, point.at);
    const parentIndent = ownLineIndent(source, point.parentStart);
    if (closeIndent !== null && parentIndent !== null && closeIndent === parentIndent) {
      const grandIndent = point.grandparentStart != null ? ownLineIndent(source, point.grandparentStart) : "";
      const step = grandIndent !== null && parentIndent.startsWith(grandIndent) && parentIndent.length > grandIndent.length
        ? parentIndent.slice(grandIndent.length)
        : "  ";
      const childIndent = parentIndent + step;
      // Insert at the start of the close tag's line, so the new line sits above it.
      return { text: `${childIndent}${markup}\n`, offset: childIndent.length, at: point.at - closeIndent.length };
    }
  }
  return { text: markup, offset: 0 };
}

function applyInsertNode(file, source, byId, rootId, component) {
  const { parentId, index, node: nodeSpec } = component;
  if (typeof parentId !== "string" || typeof index !== "number" || !nodeSpec || typeof nodeSpec !== "object") {
    return refuse("invalid-input", "insert-node requires component.parentId, component.index, and component.node");
  }
  if (!["element", "component", "slot", "raw"].includes(nodeSpec.kind)) {
    return refuse("invalid-input", `unsupported node.kind: ${nodeSpec.kind}`);
  }
  if ((nodeSpec.kind === "element" || nodeSpec.kind === "component") && typeof nodeSpec.tag !== "string") {
    return refuse("invalid-input", "node.tag is required for element/component inserts");
  }
  if (nodeSpec.kind === "component" && typeof nodeSpec.componentPath !== "string") {
    return refuse("invalid-input", "node.componentPath is required for component inserts");
  }
  if (nodeSpec.kind === "raw" && typeof nodeSpec.markup !== "string") {
    return refuse("invalid-input", "node.markup is required for raw inserts");
  }
  let rawImports = [];
  if (nodeSpec.kind === "raw" && nodeSpec.imports !== undefined) {
    const resolved = resolveRawImports(file, nodeSpec.imports);
    if (resolved.error) return refuse("invalid-input", resolved.error);
    rawImports = resolved.imports;
  }

  const parent = byId.get(parentId);
  if (!parent) return refuse("no-match", "no parent node found at the given id — the file may have changed");
  if (parent.kind === "text") {
    return refuse("invalid-input", "cannot insert into a text node — it has no children");
  }

  // Same discipline as remove-node: NEVER trust `node.span`/`position.offset` straight off
  // `byId` (unreliable for expression-kind nodes, and historically for others too — see
  // the file-level comment above `resolveAllSpans`). Every insertion offset below is
  // derived exclusively from the `spans` Map this returns.
  let spans;
  try {
    spans = resolveAllSpans(byId, rootId, source);
  } catch (err) {
    if (!(err instanceof SpanResolutionError)) throw err;
    return refuse(
      "no-match",
      "could not lexically re-locate the parent's true source span without trusting compiler offsets — refusing rather than risking corruption"
    );
  }

  const point = resolveInsertionPoint(byId, rootId, spans, source, parent, index, undefined);
  if (point == null) {
    return refuse("no-match", "could not resolve an insertion point for the given parent/index");
  }

  const laidOut = layoutInsert(source, point, buildMarkup(nodeSpec));
  const at = laidOut.at ?? point.at;
  const withNode = source.slice(0, at) + laidOut.text + source.slice(at);
  // Where the node's own markup starts — what computeInsertInverse matches span starts against.
  const insertAt = at + laidOut.offset;

  const imports = nodeSpec.kind === "component"
    ? [{ localName: nodeSpec.tag, specifier: importSpecifier(file, nodeSpec.componentPath) }]
    : rawImports;
  if (imports.length === 0) {
    return { file, range: { start: 0, end: source.length }, replacement: withNode, __insertAt: insertAt, __final: withNode };
  }
  const withImports = addImports(withNode, imports);
  if (withImports.error) return refuse("invalid-input", withImports.error);
  return {
    file,
    range: { start: 0, end: source.length },
    replacement: withImports.source,
    __insertAt: insertAt + withImports.shift,
    __final: withImports.source,
  };
}

// Adds (or reuses) a default import for each `{localName, specifier}` in `imports` to the
// frontmatter of `source`, synthesizing a frontmatter block when there is none. `shift` is how
// far the template after the frontmatter moved, for correcting an insertion offset. Refuses
// (via `error`) when a local name is already imported from a different file: a second import of
// the same name would break the page's build.
export function addImports(source, imports) {
  const fmMatch = source.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!fmMatch) {
    const lines = imports.map((i) => `import ${i.localName} from "${i.specifier}";\n`).join("");
    // `---` directly followed by `---` is a frontmatter with no line in it, which `fmMatch` misses.
    const empty = source.match(/^---\r?\n(?=---)/);
    if (empty) return { source: empty[0] + lines + source.slice(empty[0].length), shift: lines.length };
    const prefix = `---\n${lines}---\n`;
    return { source: prefix + source, shift: prefix.length };
  }
  const [, open, fmBody] = fmMatch;
  const fmBodyStart = fmMatch.index + open.length;
  let newFmBody = fmBody;
  for (const entry of imports) {
    const clash = parseImports(newFmBody).find((i) => i.localName === entry.localName && i.specifier !== entry.specifier);
    if (clash) {
      return { error: `this page already imports a different "${entry.localName}" (from ${clash.specifier}) — refusing rather than adding a conflicting import` };
    }
    newFmBody = ensureImport(newFmBody, entry).source;
  }
  return {
    source: source.slice(0, fmBodyStart) + newFmBody + source.slice(fmBodyStart + fmBody.length),
    shift: newFmBody.length - fmBody.length,
  };
}

// The import chain that would make `file` render itself if `node` were inserted into it
// (Anglesite/Anglesite#2625): from a component the node imports to `file`, through relative
// imports. `null` when the insert is safe. Runs after applyInsertNode has validated `node`.
function nestingChain(projectRoot, file, node) {
  const starts = node.kind === "component"
    ? [node.componentPath]
    : (node.imports ?? []).map((entry) => entry.componentPath).filter((path) => typeof path === "string");
  return starts.length === 0 ? null : findImportChain(projectRoot, starts, file);
}

// The `{localName, componentPath | specifier}` entries a raw insert's markup needs (#2316), for
// every component tag in `names` that `source`'s frontmatter imports. A relative specifier is
// returned as a project-relative `componentPath`, so the entry still resolves when replayed
// into a different file; anything else (an alias or package specifier) is returned verbatim.
export function importsForComponents(file, source, names) {
  if (names.length === 0) return [];
  const fmMatch = source.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!fmMatch) return [];
  const imported = parseImports(fmMatch[2]);
  const result = [];
  for (const name of new Set(names)) {
    const found = imported.find((i) => i.localName === name);
    if (!found) continue;
    if (found.specifier.startsWith("./") || found.specifier.startsWith("../")) {
      result.push({ localName: name, componentPath: posix.normalize(posix.join(posix.dirname(file), found.specifier)) });
    } else {
      result.push({ localName: name, specifier: found.specifier });
    }
  }
  return result;
}

// Validates a raw insert's caller-supplied `node.imports` and resolves each entry to
// `{localName, specifier}` relative to `file`. Strict, because each entry becomes a line of
// code in the page's frontmatter.
export function resolveRawImports(file, imports) {
  if (!Array.isArray(imports)) return { error: "node.imports must be an array" };
  const resolved = [];
  for (const entry of imports) {
    if (!entry || typeof entry !== "object" || typeof entry.localName !== "string" || !/^[A-Za-z_$][\w$]*$/.test(entry.localName)) {
      return { error: "each node.imports entry needs a localName that is a plain identifier" };
    }
    const hasPath = typeof entry.componentPath === "string";
    const hasSpecifier = typeof entry.specifier === "string";
    if (hasPath === hasSpecifier) {
      return { error: "each node.imports entry needs exactly one of componentPath or specifier" };
    }
    if (hasPath) {
      if (!validPath(entry.componentPath)) return { error: `not a project-relative .astro path: ${entry.componentPath}` };
      resolved.push({ localName: entry.localName, specifier: importSpecifier(file, entry.componentPath) });
    } else {
      if (entry.specifier.length === 0 || /["'\\\r\n]/.test(entry.specifier)) {
        return { error: "node.imports specifier must be a non-empty string without quotes, backslashes or line breaks" };
      }
      resolved.push({ localName: entry.localName, specifier: entry.specifier });
    }
  }
  return { imports: resolved };
}

// After applyInsertNode builds the final source (`finalSource`), computes insertBlock's inverse
// by re-parsing that final source fresh and locating the newly inserted node's POST-edit id —
// found by matching `insertAtInFinalSource` (the insertion offset, corrected for any
// frontmatter growth from a newly-added import) against `resolveAllSpans`' freshly resolved
// span starts. Same "resolve identity via resolveAllSpans over the fresh parse, never via id
// reuse" discipline as everywhere else in this file — the inserted node's `byId`-assigned id
// from the ORIGINAL parse is meaningless post-edit (the tree changed), so its true id has to be
// rediscovered the same lexical way every other span in this module is.
async function computeInsertInverse(file, finalSource, insertAtInFinalSource) {
  const resolved = await reresolveSpans(finalSource);
  if (!resolved) return null;
  for (const [id, span] of resolved.newSpans) {
    if (span[0] === insertAtInFinalSource) {
      return { op: "deleteBlock", component: { path: file, nodeId: id } };
    }
  }
  return null;
}

// Shared by computeInsertInverse/computeMoveInverse: re-parses `finalSource` fresh and resolves
// every node's span over it — the identity-rediscovery step both callers need (see their own
// "resolve identity via resolveAllSpans over the fresh parse, never via id reuse" comments).
// Returns `null` (a normal, expected outcome, not a bug) only when `resolveAllSpans` throws its
// own documented `SpanResolutionError` — an unresolvable node in freshly-generated markup means
// "give up, ship no inverse rather than a wrong one." Any OTHER exception is rethrown rather than
// swallowed, matching every other `resolveAllSpans` call site in this file's fail-closed
// discipline (see applyRemoveNode/applyInsertNode/applyMoveNode above).
async function reresolveSpans(finalSource) {
  const { ast } = await parse(finalSource, { position: true });
  const { byId: newById, rootId: newRootId } = buildTemplateNodeIndex(ast, finalSource);
  try {
    const newSpans = resolveAllSpans(newById, newRootId, finalSource);
    return { newById, newRootId, newSpans };
  } catch (err) {
    if (!(err instanceof SpanResolutionError)) throw err;
    return null;
  }
}

// True if `nodeId` is a descendant of `ancestorId`, walking `byId`'s `parentId` chain
// upward from `nodeId`. Used to refuse move-node when the requested destination sits
// inside the subtree of the node being moved (which would otherwise create a cycle).
export function isDescendant(byId, ancestorId, nodeId) {
  const node = byId.get(nodeId);
  let cur = node?.parentId ?? null;
  while (cur !== null) {
    if (cur === ancestorId) return true;
    cur = byId.get(cur)?.parentId ?? null;
  }
  return false;
}

// move-node is an in-source remove-then-reinsert against a single mutable string, done in
// ONE splice against the ORIGINAL (pre-removal) source rather than two sequential edits.
// Both the node's own span and the destination insertion offset are resolved from the same
// `resolveAllSpans` call, over the SAME unmutated `source` — exactly like remove-node and
// insert-node resolve their spans/offsets, and for the same reason (never trust
// `node.span`/`position.offset` straight off `byId`, see the file-level comment above
// `resolveAllSpans`).
//
// Because both offsets are resolved against the original string, removing the node's old
// text shifts every offset that came after it — including, potentially, the destination
// insertion offset. Rather than computing that shift as a separate correction pass, the
// splice below picks one of two mutually exclusive orderings directly from the ORIGINAL
// offsets:
//   - insertAt <= removeStart: the destination is at or before the node's own (trimmed)
//     removal start, so the removal happens entirely AFTER the insertion point in the
//     original string — insert first, then everything from the insertion point up to
//     removeStart carries over unshifted, and the removed range is simply dropped.
//   - insertAt >= removeEnd: the destination is at or after the node's own removal end, so
//     the removal happens entirely BEFORE the insertion point — the removed range is
//     dropped first, then everything from removeEnd up to the insertion point carries over
//     unshifted, followed by the moved node's text, then the remainder.
// A destination offset strictly BETWEEN removeStart and removeEnd would mean landing inside
// the very span being removed; the ancestor check earlier already rules out the structural
// case that would cause this (moving into your own subtree), but it's guarded again below
// as a fail-closed check rather than assumed.
async function applyMoveNode(file, source, byId, rootId, component) {
  const { nodeId, newParentId, newIndex } = component;
  if (typeof nodeId !== "string" || typeof newParentId !== "string" || typeof newIndex !== "number") {
    return refuse("invalid-input", "move-node requires component.nodeId, component.newParentId, and component.newIndex");
  }
  const node = byId.get(nodeId);
  const newParent = byId.get(newParentId);
  if (!node || !newParent) return refuse("no-match", "nodeId or newParentId not found — the file may have changed");
  if (node.parentId === null) return refuse("invalid-input", "cannot move the component's root");
  if (newParent.kind === "text") {
    return refuse("invalid-input", "cannot move a node into a text node — it has no children");
  }
  if (nodeId === newParentId || isDescendant(byId, nodeId, newParentId)) {
    return refuse("invalid-input", "cannot move a node into its own subtree");
  }

  let spans;
  try {
    spans = resolveAllSpans(byId, rootId, source);
  } catch (err) {
    if (!(err instanceof SpanResolutionError)) throw err;
    return refuse(
      "no-match",
      "could not lexically re-locate the node's true source span without trusting compiler offsets — refusing rather than risking corruption"
    );
  }
  const nodeSpan = spans.get(nodeId);
  if (!nodeSpan) {
    return refuse(
      "no-match",
      "could not lexically re-locate the node's true source span without trusting compiler offsets — refusing rather than risking corruption"
    );
  }

  // Resolve the destination offset on the ORIGINAL source, excluding the moving node from
  // `newParent`'s own children list (it may already be one of them, when reordering siblings
  // in place — see the file-level comment above `resolveInsertionOffset`).
  const point = resolveInsertionPoint(byId, rootId, spans, source, newParent, newIndex, nodeId);
  if (point == null) {
    return refuse("no-match", "could not resolve an insertion point for the given newParentId/newIndex");
  }
  // The node's own text, laid out for its destination (#2362): on its own line at the
  // destination siblings' indentation when they are one per line. `nodeOffset` is where the
  // node itself starts inside `nodeText`.
  const laidOut = layoutInsert(source, point, source.slice(nodeSpan[0], nodeSpan[1]));
  const insertAt = laidOut.at ?? point.at;
  const nodeText = laidOut.text;
  const nodeOffset = laidOut.offset;

  // Same whitespace/newline cleanup remove-node uses at the node's old location: trim a
  // leading run of horizontal whitespace back to (but not past) a preceding newline, then
  // swallow that newline too, so the old location doesn't leave a blank line behind.
  // Clamped to never cross back into the frontmatter delimiter's own newline (see
  // frontmatterBodyEnd) — same corruption remove-node's trim guards against.
  //
  // (The import-pruning gap this comment described is closed: see `removedImports` below.)
  //
  // Whitespace fidelity (#2362): the trim below strips the node's old newline + indentation,
  // and `layoutInsert` (above) gives it the destination's layout. moveBlock's inverse is
  // another moveBlock, which does the same in reverse, so a move-then-move-back on
  // one-per-line markup restores the original bytes. Layout the siblings don't show (e.g. a
  // blank line above the node) is not restored.
  let removeStart = nodeSpan[0];
  while (removeStart > 0 && (source[removeStart - 1] === " " || source[removeStart - 1] === "\t")) removeStart--;
  if (removeStart > 0 && source[removeStart - 1] === "\n") removeStart--;
  removeStart = Math.max(removeStart, frontmatterBodyEnd(source));
  const removeEnd = nodeSpan[1];

  if (insertAt > removeStart && insertAt < removeEnd) {
    return refuse("invalid-input", "insertion point falls inside the node's own span being moved");
  }

  const movingBeforeRemoval = insertAt <= removeStart;
  const rewritten = movingBeforeRemoval
    ? source.slice(0, insertAt) + nodeText + source.slice(insertAt, removeStart) + source.slice(removeEnd)
    : source.slice(0, removeStart) + source.slice(removeEnd, insertAt) + nodeText + source.slice(insertAt);

  // moveBlock's inverse moves the node back to its ORIGINAL parent/index. The moved node's own
  // new (post-move) location in `rewritten` is exactly `insertAt` in the movingBeforeRemoval
  // case (it's spliced in first, right where P1 ends) or `removeStart + (insertAt - removeEnd)`
  // otherwise (P1 is source[0:removeStart], then the removeEnd..insertAt carry-over segment,
  // THEN nodeText) — same two-case splice arithmetic `applyMoveNode`'s own doc comment above
  // describes, just solved for "where does this offset land" instead of "how do I build the
  // string". The original parent's own span-start offset maps through the identical two cases:
  // unchanged if it precedes the insertion point, shifted forward by nodeText's length if the
  // splice's insertion happens before it (only possible in the movingBeforeRemoval case, since
  // a parent always starts strictly before its own child's — and therefore removeStart's —
  // offset, so it can never itself land inside the removed range or after removeEnd).
  const originalParent = byId.get(node.parentId);
  const originalIndex = originalParent.childIds.indexOf(nodeId);
  const movedNodeOffsetInFinal = (movingBeforeRemoval ? insertAt : removeStart + (insertAt - removeEnd)) + nodeOffset;
  let originParentOffsetInFinal; // null sentinel means "the fragment root — reuse newRootId directly"
  if (originalParent.id === rootId) {
    // The fragment root has no lexical span to re-locate (resolveAllSpans never spans it) but
    // its id is always deterministically the first one assigned by buildTemplateNodeIndex's
    // counter (i.e. always "n0"), so a fresh re-parse's rootId is directly reusable — no
    // offset-matching needed for the parent side, only for the moved node itself.
    originParentOffsetInFinal = null;
  } else {
    const originalParentSpan = spans.get(node.parentId);
    originParentOffsetInFinal = originalParentSpan
      ? (movingBeforeRemoval
          ? (originalParentSpan[0] < insertAt ? originalParentSpan[0] : originalParentSpan[0] + nodeText.length)
          : originalParentSpan[0]) // always < removeStart <= insertAt in this branch — unaffected
      : undefined; // parent's own span couldn't be resolved — no inverse rather than a guess
  }
  const inverse =
    originParentOffsetInFinal === undefined
      ? null
      : await computeMoveInverse(file, rewritten, movedNodeOffsetInFinal, originParentOffsetInFinal, originalIndex);

  // Same "refuse the whole op rather than ship a no-inverse success" discipline as insertBlock
  // above: a null inverse here means either the original parent's own span couldn't be
  // re-located (originParentOffsetInFinal === undefined) or the post-move re-parse's span
  // resolution failed (computeMoveInverse) — either way, applying the move without a working
  // undo would be a silently-broken history entry from the app's perspective.
  if (!inverse) {
    return refuse("internal-error", "could not compute moveBlock's inverse (span resolution failed on the post-move re-parse) — refusing rather than applying an edit with no undo");
  }

  return { file, range: { start: 0, end: source.length }, replacement: rewritten, inverse };
}

// After applyMoveNode builds the final source (`finalSource`), computes moveBlock's inverse by
// re-parsing that final source fresh and locating (a) the moved node's own POST-move id, via
// `movedNodeOffsetInFinal`, and (b) the ORIGINAL parent's POST-move id, via
// `origParentOffsetInFinal` — both matched against resolveAllSpans' freshly resolved span
// starts, same "resolve identity via resolveAllSpans over the fresh parse, never via id reuse"
// discipline as `computeInsertInverse`. `origParentOffsetInFinal === null` means the original
// parent was the fragment root, whose id is reused directly (see the call site's comment).
async function computeMoveInverse(file, finalSource, movedNodeOffsetInFinal, origParentOffsetInFinal, originalIndex) {
  const resolved = await reresolveSpans(finalSource);
  if (!resolved) return null;
  const { newRootId, newSpans } = resolved;
  let newNodeId = null;
  let newParentId = origParentOffsetInFinal === null ? newRootId : null;
  for (const [id, span] of newSpans) {
    if (span[0] === movedNodeOffsetInFinal) newNodeId = id;
    if (origParentOffsetInFinal !== null && span[0] === origParentOffsetInFinal) newParentId = id;
  }
  if (newNodeId == null || newParentId == null) return null;
  return { op: "moveBlock", component: { path: file, nodeId: newNodeId, newParentId, newIndex: originalIndex } };
}
