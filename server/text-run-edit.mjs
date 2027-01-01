// `editText` — rich-text run editing for .astro template elements (WYSIWYG in-canvas text
// editing). Replaces an element's inner content with re-serialized "honest" inline HTML: the text
// elements in `MARKS`, such as strong and sub, and a href. The element's own line layout and the content's mark nesting order
// are kept, so writing back the runs a page holds is byte-identical (#2362). Deliberately does NOT touch Markdoc/markdown content-collection body text
// (src/content/**/*.mdoc) — no markdown AST parser exists in this sidecar (no remark/mdast/
// micromark dependency), and adding one is a separate, dependency-approval-gated slice.
// patcher.mjs's `resolveMdoc` text-search-and-replace remains the only markdown-body editing
// path until that follow-up lands.
import { readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { parse } from "@astrojs/compiler";
import { fileVersion } from "./file-version.mjs";
import { buildTemplateNodeIndex } from "./component-node-index.mjs";
import { resolveAllSpans, SpanResolutionError, escapeAttr, scanTagOpen } from "./component-structure-edit.mjs";

function refuse(reason, detail) {
  return { refused: true, reason, detail };
}

// Matches a "&" that begins a well-formed HTML character reference — named (letters/digits,
// e.g. `&nbsp;`) or numeric (`&#68;` / `&#x44;`), always semicolon-terminated. Used by
// `escapeText` below to avoid re-escaping a reference `parseHonestRuns`
// deliberately left un-decoded (see `hasUnrecoverableEntity`) — re-escaping its "&" would
// corrupt e.g. `&nbsp;` into `&amp;nbsp;` on write-back.
const ENTITY_OR_SPECIAL = /&(?:#[0-9]+;|#[xX][0-9a-fA-F]+;|[a-zA-Z][a-zA-Z0-9]*;)|[&<>{}]/g;

// "{" starts an expression in an Astro template: `<p>{name}</p>` doesn't show "{name}", it looks
// for a variable, and the page can't be built when there is none (Anglesite/Anglesite#2831).
const TEXT_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "{": "&#123;", "}": "&#125;" };

function escapeText(s) {
  // `parseHonestRuns` leaves a text as it is in the source only when it has a reference that
  // `unescapeText` can't reverse, and then each reference passes through untouched. In any other
  // text, `&lt;` is what the reader sees, such as in code about HTML.
  const special = hasUnrecoverableEntity(s) ? ENTITY_OR_SPECIAL : /[&<>{}]/g;
  return String(s).replace(special, (m) => TEXT_ESCAPES[m] ?? m);
}

/** The marks a run can have: each is the name of an HTML text element with no attributes. They are in
 *  the default nesting order, outermost first. `b`, `i` and `span` aren't here, so a text with one
 *  stays as it is in the file. */
export const MARKS = [
  "ins", "del", "strong", "em", "u", "s", "mark", "small", "q", "cite", "dfn", "abbr", "code", "kbd", "samp", "var", "sup", "sub",
];

/** Default wrapper nesting, outermost first: a link wraps the marks, in their order.
 *  `serializeRuns` follows the ORIGINAL content's order instead when it shows one (see
 *  `wrapperOrder`), so an edit doesn't re-nest `<em><strong>` as `<strong><em>` (#2362). */
const DEFAULT_ORDER = ["a", ...MARKS];

/** A run's value for one wrapper kind: its href for "a", whether it has the mark otherwise. */
function wrapperValue(run, kind) {
  if (kind === "a") return run.href;
  return (run.marks ?? []).includes(kind) ? true : undefined;
}

/** Serializes runs into the small honest inline set the spec allows (§4): `MARKS` and
 *  link. Wrappers nest in `order` (outermost first, default `DEFAULT_ORDER`), and consecutive
 *  runs that share an outer wrapper share ONE element (`<strong>a <em>b</em></strong>`, not
 *  `<strong>a </strong><strong><em>b</em></strong>`), so re-serializing parsed content gives
 *  back the same markup (#2362). Deterministic: the same runs and order always produce
 *  byte-identical markup — required for the golden tests. A run with `br` is a line break, written
 *  as `br` (the form the page already uses). */
export function serializeRuns(runs, order = DEFAULT_ORDER, br = "<br />") {
  const level = (group, depth) => {
    if (depth === order.length) return group.map((r) => (r.br ? br : escapeText(r.text))).join("");
    const kind = order[depth];
    let out = "";
    for (let i = 0; i < group.length; ) {
      const value = wrapperValue(group[i], kind);
      let j = i + 1;
      while (j < group.length && wrapperValue(group[j], kind) === value) j++;
      const inner = level(group.slice(i, j), depth + 1);
      if (value === undefined) out += inner;
      else if (kind === "a") out += `<a href="${escapeAttr(value)}">${inner}</a>`;
      else out += `<${kind}>${inner}</${kind}>`;
      i = j;
    }
    return out;
  };
  return level(runs, 0);
}

/** The wrapper nesting order the original content uses, outermost first. Each open-tag stack
 *  seen while parsing (`stacks`, outermost first) says "x wraps y" for each pair in it. The order
 *  agrees with every such pair, and is otherwise as near to DEFAULT_ORDER as it can be. It is
 *  DEFAULT_ORDER when the content disagrees with itself. */
function wrapperOrder(stacks) {
  const outerOf = new Map(DEFAULT_ORDER.map((kind) => [kind, new Set()]));
  for (const stack of stacks) stack.forEach((kind, i) => stack.slice(0, i).forEach((outer) => outerOf.get(kind).add(outer)));
  const order = [];
  while (order.length < DEFAULT_ORDER.length) {
    const next = DEFAULT_ORDER.find((kind) => !order.includes(kind) && [...outerOf.get(kind)].every((outer) => order.includes(outer)));
    if (!next) return DEFAULT_ORDER;
    order.push(next);
  }
  return order;
}

function unescapeText(s) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#123;/g, "{")
    .replace(/&#125;/g, "}")
    .replace(/&amp;/g, "&");
}

// Inverts escapeAttr (component-structure-edit.mjs): that escapes "&" first, then '"', so
// undoing it runs in the opposite order — unescape "&quot;" back to '"' first, THEN "&amp;"
// back to "&" — otherwise a literal "&quot;" that was itself escaped from a source "&amp;quot;"
// would double-unescape.
function unescapeAttr(s) {
  return s.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

// True when `s` contains an HTML character reference `unescapeText` doesn't fully reverse — any
// named or numeric reference other than `&lt;`/`&gt;`/`&amp;`/`&#123;`/`&#125;`. The node's ORIGINAL inner HTML is
// whatever a site author (or a prior hand-edit) wrote — it can carry ANY entity: `&nbsp;`,
// `&mdash;`, `&hellip;`, `&copy;`, numeric refs, etc. Decoding only the five `unescapeText`
// knows and leaving the rest untouched would smuggle a literal "&" into the reconstructed run's
// `text`, which `escapeText` then re-escapes into `&amp;name;` on write-back — silent corruption.
// `parseHonestRuns` keeps a text segment matching this raw instead of decoding it.
function hasUnrecoverableEntity(s) {
  return /&(?!lt;|gt;|amp;|#123;|#125;)(?:#[0-9]+;|#[xX][0-9a-fA-F]+;|[a-zA-Z][a-zA-Z0-9]*;)/.test(s);
}

// One honest-markup tag at the start of a string: exactly the tags `serializeRuns` writes —
// one of `MARKS` (open or close, no attributes) and `<a href="…">` / `</a>` (href
// only, double-quoted, as `escapeAttr` writes it), and a `<br>` with no attributes.
const HONEST_TAG = new RegExp(`^(?:<(\\/?)(${MARKS.join("|")})>|<a href="([^"<>]*)">|(<\\/a>)|(<br ?\\/?>))`);

/** Parses an element's ORIGINAL inner HTML into runs, or returns `null` when the content holds
 *  anything runs cannot represent (#2361): a child element or component other than the honest
 *  set, an attribute other than a lone `href` on `<a>`, an Astro `{expression}`, an HTML comment,
 *  or mismatched/unclosed tags. `null` means `editText` must refuse: replacing that
 *  content with re-serialized runs would delete it, and the undo inverse could not restore it.
 *
 *  For content that parses, the runs carry every mark and href, so the inverse is exact (multi-run
 *  content included). Re-serializing them can still differ from the original bytes only in
 *  canonical form — mark nesting order (`wrapperOrder`), a bare
 *  `&`/`>` written as an entity, all line breaks in the form of the first — never in content.
 *
 *  A line break is a run of its own, `{text: "\n", br: true}`. Its text is a line break too, so a
 *  reader that doesn't know `br` still keeps the words apart.
 *
 *  Returns `{runs, order, br}`: `order` is the wrapper nesting the content uses (`wrapperOrder`)
 *  and `br` how it writes a line break, for `serializeRuns` to keep.
 *
 *  Text entity handling is unchanged from the earlier best-effort parser: a text segment is
 *  decoded through `unescapeText` only when it holds no entity that table can't reverse
 *  (`hasUnrecoverableEntity`); otherwise it stays raw, and `escapeText`'s entity passthrough
 *  writes it back byte-for-byte. */
function parseHonestRuns(innerHtml) {
  // In Astro template text, `{` always opens an expression (and `}` closes one).
  if (/[{}]/.test(innerHtml)) return null;
  const runs = [];
  const stack = []; // open tags, innermost last: one of `MARKS`, or "a"
  const stacks = []; // every multi-tag stack a run sat under, for `wrapperOrder`
  let href;
  let br;
  let text = "";
  const push = (run) => {
    const marks = MARKS.filter((m) => stack.includes(m));
    runs.push({ ...run, marks, ...(href !== undefined ? { href } : {}) });
    if (stack.length > 1) stacks.push([...stack]);
  };
  const flush = () => {
    if (!text) return;
    push({ text: hasUnrecoverableEntity(text) ? text : unescapeText(text) });
    text = "";
  };
  let i = 0;
  while (i < innerHtml.length) {
    const lt = innerHtml.indexOf("<", i);
    if (lt === -1) {
      text += innerHtml.slice(i);
      break;
    }
    text += innerHtml.slice(i, lt);
    const m = HONEST_TAG.exec(innerHtml.slice(lt));
    if (!m) return null;
    flush();
    const [whole, closing, mark, openHref, closeA, lineBreak] = m;
    if (mark) {
      if (closing) {
        if (stack.at(-1) !== mark) return null;
        stack.pop();
      } else {
        if (stack.includes(mark)) return null;
        stack.push(mark);
      }
    } else if (openHref !== undefined) {
      if (stack.includes("a")) return null;
      stack.push("a");
      href = unescapeAttr(openHref);
    } else if (closeA) {
      if (stack.at(-1) !== "a") return null;
      stack.pop();
      href = undefined;
    } else {
      br ??= lineBreak;
      push({ text: "\n", br: true });
    }
    i = lt + whole.length;
  }
  flush();
  if (stack.length > 0) return null;
  return { runs: runs.length > 0 ? runs : [{ text: "", marks: [] }], order: wrapperOrder(stacks), br };
}

/** Trims leading whitespace from the first run (`start`) and trailing whitespace from the last
 *  (`end`), dropping runs that become empty. A line break isn't whitespace. Always returns at least one
 *  run. */
export function trimEdges(runs, start, end) {
  let out = runs.map((r) => ({ ...r }));
  if (start) {
    while (out.length > 0 && !out[0].br) {
      out[0].text = out[0].text.replace(/^\s+/, "");
      if (out[0].text !== "") break;
      out.shift();
    }
  }
  if (end) {
    while (out.length > 0 && !out.at(-1).br) {
      const last = out[out.length - 1];
      last.text = last.text.replace(/\s+$/, "");
      if (last.text !== "") break;
      out.pop();
    }
  }
  return out.length > 0 ? out : [{ text: "", marks: [] }];
}

/** The inner content of the tag-shaped node at `outer`: from its open tag's end to its close
 *  tag's start. Returns "no-open-tag" or "no-inner" when they can't be found. */
function innerBounds(source, outer) {
  const tagInfo = scanTagOpen(source, outer[0]);
  if (!tagInfo) return "no-open-tag";
  const openEnd = tagInfo.end;
  const closeStart = source.lastIndexOf("<", outer[1] - 1);
  // A self-closing/void element (e.g. `<img ... />`, `<br>`) has no real close tag to search
  // for, so `closeStart` lands back at (or before) `outer[0]`, which is always < `openEnd`.
  if (closeStart < openEnd) return "no-inner";
  return { openEnd, closeStart };
}

/** The place of the text of the node at `id`. For a list item that ends with lists, that is what it
 *  has before them: its lists are blocks of their own (Anglesite/Anglesite#2831). `hasLists` says so.
 *  A comment between or after the lists isn't text, so then it is the whole content. */
function textBounds(source, byId, spans, id) {
  const bounds = innerBounds(source, spans.get(id));
  const node = byId.get(id);
  if (typeof bounds !== "object" || node.kind !== "element" || node.tag !== "li") return bounds;
  const children = node.childIds.map((cid) => byId.get(cid));
  const isList = (child) => child?.kind === "element" && (child.tag === "ul" || child.tag === "ol");
  const lists = children.slice(children.findIndex(isList));
  if (!children.some(isList) || !lists.every((list) => isList(list) && spans.has(list.id))) return bounds;
  let end = spans.get(lists[0].id)[0];
  for (const { id: listId } of lists) {
    const [start, listEnd] = spans.get(listId);
    if (source.slice(end, start).trim() !== "") return bounds;
    end = listEnd;
  }
  if (source.slice(end, bounds.closeStart).trim() !== "") return bounds;
  return { openEnd: bounds.openEnd, closeStart: spans.get(lists[0].id)[0], hasLists: true };
}

const TAG_KINDS = new Set(["element", "component", "slot"]);
/** Elements that hold only text when they are empty. An empty `<div>` can be anything. */
const TEXT_ELEMENTS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "dt", "dd", "figcaption", "th", "td", "pre", "address"]);
const MARK_ELEMENTS = new Set([...MARKS, "a"]);
/** The marks that are never a text of their own. Any other one is, where it isn't part of a text that
 *  can be edited: such as the `<small>` that is all a footer has. */
const PART_OF_TEXT = new Set(["strong", "em", "code", "a"]);

/**
 * Which nodes hold text `editText` can edit, for `get_page_model` (#2393). Returns a Map from
 * node id to either `{ runs }` (the full runs, edges trimmed — what `editText` would accept back
 * without loss) or `{ textEditable: false }` (the node has its own text, but also content
 * `editText` would refuse to rewrite: a component, an `{expression}`, …).
 *
 * A node gets runs when its whole inner content passes `parseHonestRuns` and holds text — either
 * a direct text child or a single mark or link (`<p><strong>All bold</strong></p>`).
 * Several inline children and no direct text (`<nav><a>…</a><a>…</a></nav>`) is a container, not
 * a paragraph, so its children are looked at instead. So is `<footer><small>…</small></footer>`. Nothing below a node with runs is reported:
 * the runs already cover it. Below a locked node, its own bold, italic, code and links are skipped too, so
 * the bold word inside a locked sentence doesn't become editable on its own.
 *
 * An empty paragraph, heading, list item, table cell, address or code block gets no runs but an empty list: a
 * new one starts empty.
 *
 * A list item with text and then lists in it gets `ownRuns`, the text before the lists. It isn't
 * `runs`, because those are all that a node holds. The items in its lists are looked at as usual.
 *
 * If the page's spans can't be resolved, nothing is reported, and every node stays read-only.
 */
export function editableTextByNode(byId, rootId, source) {
  const result = new Map();
  let spans;
  try {
    spans = resolveAllSpans(byId, rootId, source);
  } catch (err) {
    if (!(err instanceof SpanResolutionError)) throw err;
    return result;
  }
  const visit = (id, parentLocked) => {
    const node = byId.get(id);
    if (!node) return;
    if (parentLocked && node.kind === "element" && PART_OF_TEXT.has(node.tag)) return;
    let locked = false;
    if (TAG_KINDS.has(node.kind)) {
      const children = node.childIds.map((cid) => byId.get(cid));
      const hasText = children.some((c) => c?.kind === "text");
      const own = spans.has(id) ? textBounds(source, byId, spans, id) : null;
      const ownText = own?.hasLists ? parseHonestRuns(source.slice(own.openEnd, own.closeStart)) : null;
      if (ownText) {
        const isBlank = ownText.runs.every((r) => r.text.trim() === "");
        // A reader that doesn't know `ownRuns` must still leave the text alone.
        result.set(id, { ownRuns: isBlank ? [] : trimEdges(ownText.runs, true, true), ...(hasText ? { textEditable: false } : {}) });
        for (const child of children) if (child.tag === "ul" || child.tag === "ol") visit(child.id, false);
        return;
      }
      if (children.length === 0 && TEXT_ELEMENTS.has(node.tag) && spans.has(id)) {
        const bounds = innerBounds(source, spans.get(id));
        if (typeof bounds === "object" && /^\s*$/.test(source.slice(bounds.openEnd, bounds.closeStart))) {
          result.set(id, { runs: [] });
        }
        return;
      }
      if (node.tag === "pre" && spans.has(id)) {
        // Spaces count in code. Only the line break right after `<pre>` isn't part of the text.
        const bounds = innerBounds(source, spans.get(id));
        const parsed = typeof bounds === "object"
          ? parseHonestRuns(source.slice(bounds.openEnd, bounds.closeStart).replace(/^\r?\n/, ""))
          : null;
        const isBlank = parsed?.runs.every((r) => r.text.trim() === "");
        if (parsed) result.set(id, { runs: isBlank ? [] : trimEdges(parsed.runs, false, true) });
        else if (hasText) result.set(id, { textEditable: false });
        if (parsed) return;
      }
      const isMark = (child) => child?.kind === "element" && MARK_ELEMENTS.has(child.tag);
      const loneMark = children.length === 1 && isMark(children[0]) &&
        (TEXT_ELEMENTS.has(node.tag) || PART_OF_TEXT.has(children[0].tag));
      // Such as `<strong>a</strong><br><em>b</em>`: a text in which each word has a format. A row of
      // links stays a container.
      const allMarks = TEXT_ELEMENTS.has(node.tag) && children.some((child) => isMark(child) && child.tag !== "a") &&
        children.every((child) => isMark(child) || (child?.kind === "element" && child.tag === "br"));
      if (hasText || loneMark || allMarks) {
        const outer = spans.get(id);
        const bounds = outer ? innerBounds(source, outer) : null;
        const parsed = typeof bounds === "object" && bounds !== null
          ? parseHonestRuns(source.slice(bounds.openEnd, bounds.closeStart))
          : null;
        if (parsed && parsed.runs.some((r) => r.text.trim() !== "")) {
          result.set(id, { runs: trimEdges(parsed.runs, true, true) });
          return;
        }
        if (hasText) {
          result.set(id, { textEditable: false });
          locked = true;
        }
      }
    }
    for (const cid of node.childIds) visit(cid, locked);
  };
  visit(rootId, false);
  return result;
}

export async function resolveTextRuns(projectRoot, edit) {
  const { component } = edit;
  if (!component || typeof component !== "object") return refuse("invalid-input", "component payload is required for editText");
  const { path: relPath, baseVersion, textNodeId, runs } = component;
  if (typeof relPath !== "string" || !relPath.endsWith(".astro") || normalize(relPath).startsWith("..") || relPath.startsWith("/")) {
    return refuse("invalid-input", `not a project-relative .astro path: ${relPath}`);
  }
  if (typeof textNodeId !== "string" || !Array.isArray(runs)) {
    return refuse("invalid-input", "editText requires component.textNodeId and component.runs");
  }

  const absPath = join(projectRoot, relPath);
  let source;
  try {
    source = readFileSync(absPath, "utf-8");
  } catch (err) {
    return refuse("read-failed", `read ${relPath}: ${err.message}`);
  }
  if (fileVersion(source) !== baseVersion) return refuse("stale", `${relPath} changed since the model was fetched`);

  let ast;
  try {
    ({ ast } = await parse(source, { position: true }));
  } catch (err) {
    return refuse("parse-failed", `parse ${relPath}: ${err.message}`);
  }
  const { byId, rootId } = buildTemplateNodeIndex(ast, source);
  const node = byId.get(textNodeId);
  // Tag-shaped kinds only — same set `set-attr` (component-structure-edit.mjs) treats
  // uniformly, since the open/close-tag boundary scan below doesn't depend on which of these
  // three it is. A block editor's blocks are frequently component instances (e.g.
  // `<Badge>New</Badge>`), so excluding "component"/"slot" would refuse a common real case.
  if (!node || !["element", "component", "slot"].includes(node.kind)) {
    return refuse("no-match", "editText requires an element/component/slot node id from get_page_model");
  }

  let spans;
  try {
    spans = resolveAllSpans(byId, rootId, source);
  } catch (err) {
    if (!(err instanceof SpanResolutionError)) throw err;
    return refuse("no-match", "could not lexically re-locate the node's true source span without trusting compiler offsets — refusing rather than risking corruption");
  }
  const outer = spans.get(textNodeId);
  if (!outer) return refuse("no-match", "could not lexically re-locate the node's true source span");

  // Inner-content boundary: the open tag's end through the matching close tag's start. Both
  // are re-derived from the source text at the already-verified `outer` span rather than
  // trusted from the AST — same discipline as every other resolver in this module set.
  //
  // The open tag's end is found via `scanTagOpen` (component-structure-edit.mjs) rather than a
  // naive `indexOf(">", ...)` — a stray literal ">" inside a quoted attribute value (e.g.
  // `<p title="a>b">`) would otherwise fool a naive forward scan into landing INSIDE the
  // attribute list, corrupting the splice. `scanTagOpen` skips quoted values and brace-delimited
  // attribute expressions the same way `resolveAllSpans` already does when it first resolved
  // `outer` itself.
  const bounds = textBounds(source, byId, spans, textNodeId);
  if (bounds === "no-open-tag") return refuse("no-match", "could not resolve the element's opening tag");
  if (bounds === "no-inner") return refuse("no-match", "could not resolve the element's inner-content boundary");
  const { openEnd, closeStart } = bounds;

  const originalInner = source.slice(openEnd, closeStart);
  // #2361: never rewrite markup the runs model can't hold. Replacing it would delete it, and the
  // inverse could not bring it back.
  const parsed = parseHonestRuns(originalInner);
  if (!parsed) {
    return refuse(
      "unsupported-content",
      "the element holds markup editText cannot represent (a child component, an element that is not a plain text element such as strong or sub, an attribute other than a lone href, an {expression}, or a comment) — refusing rather than deleting it",
    );
  }

  // Keep the element's own layout (#2362): when its content starts on a new line (or its close
  // tag does), that newline + indentation is formatting, not text. It stays as it is, and the
  // runs are written between it — trimmed of their own edge whitespace, which in HTML renders
  // the same. The inverse runs drop that formatting too, so undo restores the original bytes.
  // Whitespace-only content has no text to sit between, so it keeps no layout.
  const blank = /^\s*$/.test(originalInner);
  // In code the spaces at the start are text.
  const lead = blank ? "" : (node.tag === "pre" ? /^(\r?\n)?/ : /^\s*/).exec(originalInner)[0];
  // Before a list, the space at the end is the layout of that list.
  const trail = blank && !bounds.hasLists ? "" : /\s*$/.exec(originalInner)[0];
  const keepLead = lead.includes("\n") ? lead : "";
  const keepTrail = trail.includes("\n") ? trail : "";
  const isLeadTrimmed = keepLead !== "" && node.tag !== "pre";
  const textRuns = isLeadTrimmed || keepLead === "" ? parsed.runs : parseHonestRuns(originalInner.slice(keepLead.length)).runs;
  const originalRuns = trimEdges(textRuns, isLeadTrimmed, keepTrail !== "");
  const inverse = { op: "editText", component: { path: relPath, textNodeId, runs: originalRuns } };
  const newRuns = trimEdges(runs, isLeadTrimmed, keepTrail !== "");
  const text = serializeRuns(newRuns, parsed.order, parsed.br);
  // A browser drops a newline right after `<pre>`, so code that starts with one needs two.
  const extra = node.tag === "pre" && keepLead === "" && text.startsWith("\n") ? "\n" : "";
  const replacement = keepLead + extra + text + keepTrail;
  return { file: relPath, range: { start: openEnd, end: closeStart }, replacement, inverse };
}
