// Shared depth-first node index for one .astro component's template — the
// single source of truth for node `id` assignment, consumed by BOTH the
// read-only component-model.mjs and the structural write resolver
// (component-structure-edit.mjs), so the two always agree on identity for
// the same source (same deterministic walk over the same parsed AST).

const JSX_CHILD_TYPES = new Set(["element", "component", "custom-element", "fragment"]);

export function isZoneNode(n) {
  return n.type === "frontmatter" || (n.type === "element" && (n.name === "style" || n.name === "script"));
}

// @astrojs/compiler (4.0.0) reports `position.*.offset` as a UTF-8 BYTE offset into the
// source (an artifact of the underlying WASM parser operating on byte slices), not a
// JavaScript-string (UTF-16 code unit) index. Any character that takes more than one
// UTF-8 byte — astral-plane emoji, but also ordinary accented Latin/CJK/etc characters —
// appearing anywhere EARLIER in the source makes `.offset` diverge from the index
// `source.slice()` actually needs, silently corrupting the span of every node that
// follows it (not a fixed/predictable delta — it accumulates per multi-byte character).
//
// `.line`/`.column`, by contrast, ARE computed in UTF-16 code-unit terms matching JS
// string semantics (verified directly against @astrojs/compiler@4.0.0 across text
// nodes, attribute values, and multiple/nested astral-plane characters — see
// tests/component-node-index.test.ts). So every span below is derived by converting
// (line, column) to a source-string index via `lineStarts`; `.offset` is never consulted.
//
// This does NOT fix the separate, pre-existing bug where "expression"-kind nodes report
// an off-by-one start (and an end offset that can exceed the source's length entirely)
// regardless of Unicode — that's a distinct compiler quirk in how expression boundaries
// are computed, not an offset-encoding mismatch, and line/column are equally wrong for
// those nodes. See server/component-structure-edit.mjs's `resolveAllSpans` for the
// lexical-rediscovery strategy the write path uses instead of trusting positions at all.
export function buildLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10 /* "\n" */) starts.push(i + 1);
  }
  return starts;
}

export function offsetFromLineColumn(lineStarts, pos) {
  if (!pos) return null;
  const lineStart = lineStarts[pos.line - 1];
  if (lineStart == null) return null;
  return lineStart + (pos.column - 1);
}

/** Where an attribute is in the source, as `[start, end]`, or `[null, null]` when its end can't be found.
 *
 *  The compiler gives only the start, so the end is read from the source. The length of the value says
 *  nothing about it: the compiler gives the value as a browser reads it, and `&amp;` is then one character
 *  long, so an edit beside such an attribute was written into the middle of it. Only code has
 *  the same length in the two. */
function attrSpan(a, lineStarts, source) {
  const start = offsetFromLineColumn(lineStarts, a.position?.start);
  if (start == null) return [null, null];
  const skipSpace = (i) => i + /^\s*/.exec(source.slice(i, i + 200))[0].length;

  if (a.kind === "shorthand" || a.kind === "spread") {
    // `{name}` and `{...object}`: the compiler's start is the code, after the brace.
    const close = skipSpace(start + a.name.length);
    return source[close] === "}" ? [source.lastIndexOf("{", start - 1), close + 1] : [null, null];
  }
  const afterName = start + a.name.length;
  if (a.kind === "empty") return [start, afterName];
  const equals = skipSpace(afterName);
  if (source[equals] !== "=") return [null, null];
  const from = skipSpace(equals + 1);
  switch (source[from]) {
    case '"':
    case "'":
    case "`": { // the compiler also ends a template string at the first one
      const close = source.indexOf(source[from], from + 1);
      return close === -1 ? [null, null] : [start, close + 1];
    }
    case "{": {
      const end = from + (a.value ?? "").length + 1;
      return source[end] === "}" ? [start, end + 1] : [null, null];
    }
    default:
      return [start, from + /^[^\s>]*/.exec(source.slice(from))[0].length];
  }
}

function attrsOf(n, lineStarts, source) {
  // NOTE: `a.value ?? null` intentionally does NOT special-case
  // `a.kind === "empty"` — @astrojs/compiler gives empty (valueless)
  // attributes like `disabled` a value of `""` (not null/undefined), and the
  // pre-refactor NodeBuilder preserved that `""` in the model's public JSON.
  // Special-casing empty attrs to `null` here would silently change
  // component-model.mjs's output for a case none of its existing tests cover.
  //
  // `kind` (@astrojs/compiler's own attribute-kind enum: quoted/empty/expression/spread/
  // shorthand/template-literal) is carried internally so component-extract-edit.mjs can tell a
  // literal string attribute (`class="card"`, kind "quoted") apart from a dynamic one
  // (`class={x}`, kind "expression") when deciding what's "obvious" enough to hoist into a
  // prop. It's intentionally NOT surfaced by component-model.mjs's public JSON —
  // `toPublicNode` there whitelists `{name, value}` only, so adding this field here doesn't
  // change the get_component_model wire contract.
  return (n.attributes ?? []).map((a) => ({
    name: a.name,
    value: a.value ?? null,
    kind: a.kind,
    span: attrSpan(a, lineStarts, source),
  }));
}

function baseSpanLoc(n, lineStarts) {
  const start = n.position?.start;
  const end = n.position?.end;
  return {
    span: [offsetFromLineColumn(lineStarts, start), offsetFromLineColumn(lineStarts, end)],
    loc: start ? { line: start.line, column: start.column } : null,
  };
}

export function buildTemplateNodeIndex(ast, source) {
  const byId = new Map();
  let next = 0;
  const nextId = () => `n${next++}`;
  const lineStarts = buildLineStarts(source);

  const rootId = nextId();
  const rootChildIds = [];
  byId.set(rootId, {
    id: rootId,
    kind: "fragment",
    tag: null,
    attrs: [],
    span: [0, source.length],
    loc: null,
    parentId: null,
    childIds: rootChildIds,
  });

  function visit(n, parentId) {
    let record;
    switch (n.type) {
      case "element":
        record = {
          id: nextId(),
          kind: n.name === "slot" ? "slot" : "element",
          tag: n.name,
          attrs: attrsOf(n, lineStarts, source),
          ...baseSpanLoc(n, lineStarts),
          parentId,
          childIds: [],
        };
        break;
      case "component":
      case "custom-element":
        record = {
          id: nextId(),
          kind: "component",
          tag: n.name,
          attrs: attrsOf(n, lineStarts, source),
          ...baseSpanLoc(n, lineStarts),
          parentId,
          childIds: [],
        };
        break;
      case "fragment":
        record = {
          id: nextId(),
          kind: "fragment",
          tag: null,
          attrs: attrsOf(n, lineStarts, source),
          ...baseSpanLoc(n, lineStarts),
          parentId,
          childIds: [],
        };
        break;
      case "expression": {
        record = { id: nextId(), kind: "expression", tag: null, attrs: [], ...baseSpanLoc(n, lineStarts), parentId, childIds: [] };
        byId.set(record.id, record);
        for (const c of n.children ?? []) {
          if (!JSX_CHILD_TYPES.has(c.type)) continue;
          const child = visit(c, record.id);
          if (child) record.childIds.push(child.id);
        }
        return record;
      }
      case "text": {
        const value = (n.value ?? "").trim();
        if (!value) return null;
        record = {
          id: nextId(),
          kind: "text",
          tag: null,
          attrs: [],
          text: value.slice(0, 80),
          ...baseSpanLoc(n, lineStarts),
          parentId,
          childIds: [],
        };
        byId.set(record.id, record);
        return record;
      }
      default:
        return null; // comment, doctype
    }
    byId.set(record.id, record);
    for (const c of n.children ?? []) {
      if (isZoneNode(c)) continue;
      const child = visit(c, record.id);
      if (child) record.childIds.push(child.id);
    }
    return record;
  }

  const topLevel = (ast.children ?? []).filter((n) => !isZoneNode(n));
  for (const n of topLevel) {
    const child = visit(n, rootId);
    if (child) rootChildIds.push(child.id);
  }

  return { byId, rootId };
}

/** Projects one indexed node (and its subtree) into the public TemplateNode shape returned by
 *  get_component_model / get_page_model. Shared so both read paths serialize identically. */
export function toPublicNode(byId, id) {
  const r = byId.get(id);
  const node = {
    id: r.id,
    kind: r.kind,
    tag: r.tag,
    attrs: r.attrs.map(({ name, value }) => ({ name, value })),
    span: r.span,
    loc: r.loc,
    children: r.childIds.map((cid) => toPublicNode(byId, cid)),
  };
  if (r.text !== undefined) node.text = r.text;
  return node;
}
