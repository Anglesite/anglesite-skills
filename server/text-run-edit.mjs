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
import { FORMULA_TEXT, formulaAt, isFormula, withoutFormulas } from "./formula.mjs";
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

/** The marks a run can have: each is the name of an HTML text element with no attributes, but `bdo-ltr`
 *  and `bdo-rtl`, which are `<bdo>` with that direction. They are in the default nesting order,
 *  outermost first. `span` isn't here, so a text with one stays as it is in the file. */
export const MARKS = [
  "bdi", "bdo-ltr", "bdo-rtl", "ins", "del", "strong", "b", "em", "i", "u", "s", "mark", "small", "q", "cite", "dfn", "abbr", "code", "kbd", "samp", "var", "sup", "sub",
];

/** What a run can have that isn't a mark: `time` and `ruby` with a value of their own, `wbr`, and `math`,
 *  a whole MathML formula.
 *  `ruby-pairs` isn't an element: it says that a client reads `rubyStart` and `rp` (`RUBY_ELEMENT`). */
const VALUES = ["time", "ruby", "ruby-pairs", "wbr", "math"];

/** All of the inline elements that a client can name in `get_page_model`'s `marks`. */
export const INLINE = [...MARKS, ...VALUES];

/** What a client knows that doesn't say (v1.18.0). A text with another element is read-only for it: it
 *  would drop that element from the text, because it reads the text back from its own page. */
const INLINE_BY_DEFAULT = INLINE.filter((kind) => !["bdi", "bdo-ltr", "bdo-rtl", "b", "i", ...VALUES].includes(kind));

const openTag = (mark) => (mark.startsWith("bdo-") ? `<bdo dir="${mark.slice(4)}">` : `<${mark}>`);
const tagOf = (mark) => mark.replace(/-.*/, "");

/** Default wrapper nesting, outermost first: a link wraps the rest. A `<ruby>` comes next, because one
 *  that is cut in two would have its reading twice.
 *  `serializeRuns` follows the ORIGINAL content's order instead when it shows one (see
 *  `wrapperOrder`), so an edit doesn't re-nest `<em><strong>` as `<strong><em>` (#2362). */
const DEFAULT_ORDER = ["a", "ruby", "time", ...MARKS];

/** A run's value for one wrapper kind: its address, its date or its reading, or whether it has the mark. */
function wrapperValue(run, kind) {
  if (kind === "a") return run.href;
  if (kind === "time" || kind === "ruby") return run[kind];
  return (run.marks ?? []).includes(kind) ? true : undefined;
}

/** Serializes runs into the small honest inline set the spec allows (§4): `MARKS` and
 *  link, `<time>` and `<ruby>`. Wrappers nest in `order` (outermost first, default `DEFAULT_ORDER`), and consecutive
 *  runs that share an outer wrapper share ONE element (`<strong>a <em>b</em></strong>`, not
 *  `<strong>a </strong><strong><em>b</em></strong>`), so re-serializing parsed content gives
 *  back the same markup (#2362). Deterministic: the same runs and order always produce
 *  byte-identical markup — required for the golden tests. A run with `br` is a line break, and
 *  one with `wbr` a place where a long word can break. They are written as `br` and `wbr` (the form
 *  the page already uses). One with `math` is a formula, and its source is written as it is.
 *
 *  Each reading in a `<ruby>` is over the text right before it, so one `<ruby>` can have several pairs of
 *  the two. `rubyStart: "pair"` on a run starts the next pair in the same `<ruby>`, and `"ruby"` starts
 *  another `<ruby>` after one with the same reading. `rp` has the two brackets around the reading, for a
 *  reader that can't show it over the text. */
export function serializeRuns(runs, order = DEFAULT_ORDER, br = "<br />", wbr = "<wbr>") {
  const level = (group, depth) => {
    if (depth === order.length) return group.map((r) => (r.br ? br : r.wbr ? wbr : r.math ?? escapeText(r.text))).join("");
    const kind = order[depth];
    let out = "";
    for (let i = 0; i < group.length; ) {
      const value = wrapperValue(group[i], kind);
      let j = i + 1;
      while (j < group.length && continues(group[j], group[j - 1], kind)) j++;
      const inner = level(group.slice(i, j), depth + 1);
      if (value === undefined) out += inner;
      else if (kind === "a") out += `<a href="${escapeAttr(value)}">${inner}</a>`;
      else if (kind === "time") out += `<time${value === "" ? "" : ` datetime="${escapeAttr(value)}"`}>${inner}</time>`;
      else if (kind === "ruby") out += `<ruby>${rubyPairs(group.slice(i, j)).map((pair) => level(pair, depth + 1) + reading(pair[0])).join("")}</ruby>`;
      else out += `${openTag(kind)}${inner}</${tagOf(kind)}>`;
      i = j;
    }
    return out;
  };
  return level(runs, 0);
}

/** Whether `run` is in the same wrapper as `previous`, the run before it. */
function continues(run, previous, kind) {
  if (kind === "ruby" && run.ruby !== undefined && previous.ruby !== undefined && run.rubyStart) return run.rubyStart === "pair";
  return wrapperValue(run, kind) === wrapperValue(previous, kind);
}

/** The runs of one `<ruby>`, in a list for each reading. */
function rubyPairs(runs) {
  const pairs = [];
  runs.forEach((run, i) => (i === 0 || run.rubyStart === "pair" ? pairs.push([run]) : pairs.at(-1).push(run)));
  return pairs;
}

function reading({ ruby, rp }) {
  const text = `<rt>${escapeText(ruby)}</rt>`;
  return rp ? `<rp>${escapeText(rp[0])}</rp>${text}<rp>${escapeText(rp[1])}</rp>` : text;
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
// one of `MARKS` (no attributes, but for the direction of `<bdo>`), `<a href="…">` (href
// only, double-quoted, as `escapeAttr` writes it), `<time>` with a `datetime` or none, `<ruby>` with an
// `<rt>` after each part of its text, and a `<br>` and a `<wbr>` with no attributes.
const PLAIN_MARKS = MARKS.filter((mark) => !mark.startsWith("bdo-"));
const OPEN_TAG = new RegExp(`^<(?:(${PLAIN_MARKS.join("|")})|bdo dir="(ltr|rtl)"|a href="([^"<>]*)"|time(?: datetime="([^"<>]+)")?)>`);
const CLOSE_TAG = new RegExp(`^</(${PLAIN_MARKS.join("|")}|bdo|a|time)>`);
const BREAK_TAG = /^<(w?br) ?\/?>/;
// The reading of the text right before it, with brackets on its two sides or none.
const READING = "(?:<rp>([^<>]*)</rp><rt>([^<>]*)</rt><rp>([^<>]*)</rp>|<rt>([^<>]*)</rt>)";
const READING_TAGS = new RegExp(`^${READING}`);
// A `<ruby>` is honest when it is only text and its reading, one or more times. W3C's `<rb>` and `<rtc>`,
// and two readings for one text, aren't: no run says which text such a reading belongs to.
const RUBY_ELEMENT = new RegExp(`^<ruby>((?:(?:(?!</?(?:ruby|rt|rp|rb|rtc)\\b)[\\s\\S])+${READING})+)</ruby>`);

/** Parses an element's ORIGINAL inner HTML into runs, or returns `null` when the content holds
 *  anything runs cannot represent (#2361), or an element that isn't in `known`: a child element or
 *  component other than the honest set, an attribute other than those that `OPEN_TAG` names, an Astro `{expression}`, an HTML comment,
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
 *  A `<wbr>` is a run of its own too, `{text: "\u200b", wbr: true}`: a zero-width space, which is the
 *  same thing as a character.
 *
 *  A `<math>` is a run of its own too, `{text: "\ufffc", math: "<math>…</math>"}`, with the formula as it
 *  is in the source. One that `formulaAt` doesn't take gives `null`.
 *
 *  Two `<time>` with the same date right after each other would be written back as one, so they give
 *  `null`. Of two such `<ruby>`, the second one says so (`rubyStart`).
 *
 *  Returns `{runs, order, br, wbr}`: `order` is the wrapper nesting the content uses (`wrapperOrder`)
 *  and `br` and `wbr` how it writes those, for `serializeRuns` to keep.
 *
 *  Text entity handling is unchanged from the earlier best-effort parser: a text segment is
 *  decoded through `unescapeText` only when it holds no entity that table can't reverse
 *  (`hasUnrecoverableEntity`); otherwise it stays raw, and `escapeText`'s entity passthrough
 *  writes it back byte-for-byte. */
function parseHonestRuns(innerHtml, known = INLINE) {
  // In Astro template text, `{` always opens an expression (and `}` closes one).
  if (/[{}]/.test(known.includes("math") ? withoutFormulas(innerHtml) : innerHtml)) return null;
  const runs = [];
  const stack = []; // open tags, innermost last: one of `MARKS`, or "a", "time" or "ruby"
  const stacks = []; // every multi-tag stack a run sat under, for `wrapperOrder`
  const values = {}; // the address, the date and the reading of the open ones
  let readings = []; // those of the open `<ruby>`, from the one for the text right here
  let rubyStart; // for the next run
  let runsBefore = 0; // how many there were when the text of this reading started
  const written = {};
  let ended = null; // the `<time>` that ended right here
  let text = "";
  const decoded = (raw) => (hasUnrecoverableEntity(raw) ? raw : unescapeText(raw));
  const push = (run) => {
    const marks = MARKS.filter((m) => stack.includes(m));
    runs.push({ ...run, marks, ...values, ...(rubyStart ? { rubyStart } : {}) });
    rubyStart = undefined;
    if (stack.length > 1) stacks.push([...stack]);
  };
  const flush = () => {
    if (!text) return;
    push({ text: decoded(text) });
    text = "";
  };
  const open = (kind, field, value) => {
    if (stack.includes(kind) || (kind !== "a" && !known.includes(kind))) return false;
    if (ended?.kind === kind && ended.value === value) return false;
    if (kind === "ruby" && runs.at(-1)?.ruby === value) {
      if (!known.includes("ruby-pairs")) return false;
      rubyStart = "ruby";
    }
    stack.push(kind);
    if (field) values[field] = value;
    return true;
  };
  const close = (isKind) => {
    const kind = stack.pop();
    if (kind === undefined || !isKind(kind)) return false;
    const field = kind === "a" ? "href" : kind;
    ended = kind === "time" ? { kind, value: values[field] } : null;
    delete values[field];
    if (kind === "ruby") delete values.rp;
    return true;
  };
  const openRuby = (content) => {
    readings = Array.from(content.matchAll(new RegExp(READING, "g")), ([, before, inside, after, alone]) =>
      alone === undefined ? { ruby: decoded(inside), rp: [decoded(before), decoded(after)] } : { ruby: decoded(alone) });
    const [{ ruby, rp }] = readings;
    if ((readings.length > 1 || rp) && !known.includes("ruby-pairs")) return false;
    runsBefore = runs.length;
    if (!open("ruby", "ruby", ruby)) return false;
    if (rp) values.rp = rp;
    return true;
  };
  /** At a reading: the text of the next one starts after it. A reading needs text to go over. */
  const endReading = () => {
    if (stack.at(-1) !== "ruby" || runs.length === runsBefore) return false;
    readings.shift();
    if (readings.length === 0) return true;
    runsBefore = runs.length;
    rubyStart = "pair";
    values.ruby = readings[0].ruby;
    delete values.rp;
    if (readings[0].rp) values.rp = readings[0].rp;
    return true;
  };
  let i = 0;
  while (i < innerHtml.length) {
    const lt = innerHtml.indexOf("<", i);
    if (lt === -1) {
      text += innerHtml.slice(i);
      break;
    }
    text += innerHtml.slice(i, lt);
    if (lt > i) ended = null;
    flush();
    const rest = innerHtml.slice(lt);
    let m;
    if ((m = OPEN_TAG.exec(rest))) {
      const [whole, mark, direction, href, date] = m;
      const isOpen = mark ? open(mark)
        : direction ? open(`bdo-${direction}`)
        : href !== undefined ? open("a", "href", unescapeAttr(href))
        : open("time", "time", whole === "<time>" ? "" : unescapeAttr(date));
      if (!isOpen) return null;
    } else if ((m = CLOSE_TAG.exec(rest))) {
      if (!close((kind) => tagOf(kind) === m[1])) return null;
    } else if ((m = BREAK_TAG.exec(rest))) {
      const [whole, tag] = m;
      if (tag === "wbr" && !known.includes("wbr")) return null;
      written[tag] ??= whole;
      push(tag === "br" ? { text: "\n", br: true } : { text: "\u200b", wbr: true });
      ended = null;
    } else if ((m = RUBY_ELEMENT.exec(rest))) {
      if (!openRuby(m[1])) return null;
      m = ["<ruby>"]; // its text can have formats, so that is read as any other
    } else if ((m = READING_TAGS.exec(rest))) {
      if (!endReading()) return null;
    } else if ((m = /^<\/ruby>/.exec(rest))) {
      if (!close((kind) => kind === "ruby")) return null;
    } else if (known.includes("math") && (m = [formulaAt(innerHtml, lt)])[0] !== null) {
      push({ text: FORMULA_TEXT, math: m[0] });
      ended = null;
    } else {
      return null;
    }
    i = lt + m[0].length;
  }
  flush();
  if (stack.length > 0) return null;
  return { runs: runs.length > 0 ? runs : [{ text: "", marks: [] }], order: wrapperOrder(stacks), ...written };
}

/** Trims leading whitespace from the first run (`start`) and trailing whitespace from the last
 *  (`end`), dropping runs that become empty. A line break and a `<wbr>` aren't whitespace. Always returns at least one
 *  run. */
export function trimEdges(runs, start, end) {
  let out = runs.map((r) => ({ ...r }));
  if (start) {
    while (out.length > 0 && !out[0].br && !out[0].wbr) {
      out[0].text = out[0].text.replace(/^\s+/, "");
      if (out[0].text !== "") break;
      out.shift();
    }
  }
  if (end) {
    while (out.length > 0 && !out.at(-1).br && !out.at(-1).wbr) {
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
const TEXT_ELEMENTS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "dt", "dd", "figcaption", "th", "td", "pre", "address", "caption", "summary", "legend", "label", "button"]);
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
 * An empty paragraph, heading, list item, table cell, summary or other text element gets no runs but an empty list: a
 * new one starts empty.
 *
 * A list item with text and then lists in it gets `ownRuns`, the text before the lists. It isn't
 * `runs`, because those are all that a node holds. The items in its lists are looked at as usual.
 *
 * `known` are the inline elements that the reader knows (`INLINE`). A text with another one is locked.
 *
 * For a reader that knows `math`, a `<math>` outside such a text is one thing: it gets `{ math }`, its
 * source, and no children, because a letter of a formula isn't a text of its own. One with an
 * `{expression}` in it gets `{ textEditable: false }` in place of the source.
 *
 * If the page's spans can't be resolved, nothing is reported, and every node stays read-only.
 */
export function editableTextByNode(byId, rootId, source, known = INLINE_BY_DEFAULT) {
  const result = new Map();
  const markElements = new Set(["a", ...known.filter((kind) => kind !== "wbr").map(tagOf)]);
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
    if (node.kind === "element" && node.tag === "math" && known.includes("math")) {
      const math = spans.has(id) ? formulaAt(source, spans.get(id)[0]) : null;
      result.set(id, { ...(math === null ? { textEditable: false } : { math }), children: [] });
      return;
    }
    let locked = false;
    if (TAG_KINDS.has(node.kind)) {
      const children = node.childIds.map((cid) => byId.get(cid));
      const hasText = children.some((c) => c?.kind === "text");
      const own = spans.has(id) ? textBounds(source, byId, spans, id) : null;
      const ownText = own?.hasLists ? parseHonestRuns(source.slice(own.openEnd, own.closeStart), known) : null;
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
          ? parseHonestRuns(source.slice(bounds.openEnd, bounds.closeStart).replace(/^\r?\n/, ""), known)
          : null;
        const isBlank = parsed?.runs.every((r) => r.text.trim() === "");
        if (parsed) result.set(id, { runs: isBlank ? [] : trimEdges(parsed.runs, false, true) });
        else if (hasText) result.set(id, { textEditable: false });
        if (parsed) return;
      }
      const isMark = (child) => child?.kind === "element" && markElements.has(child.tag);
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
          ? parseHonestRuns(source.slice(bounds.openEnd, bounds.closeStart), known)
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
  if (runs.some((run) => run?.math !== undefined && !isFormula(run.math))) {
    return refuse("invalid-input", "the math of a run must be one whole <math> element, with { and } written as &#123; and &#125;");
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
      "the element holds markup editText cannot represent (a child component, an element that is not a plain text element such as strong or sub, an attribute other than a lone href, datetime or dir, an {expression}, or a comment outside a formula) — refusing rather than deleting it",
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
  const text = serializeRuns(newRuns, parsed.order, parsed.br, parsed.wbr);
  // A browser drops a newline right after `<pre>`, so code that starts with one needs two.
  const extra = node.tag === "pre" && keepLead === "" && text.startsWith("\n") ? "\n" : "";
  const replacement = keepLead + extra + text + keepTrail;
  return { file: relPath, range: { start: openEnd, end: closeStart }, replacement, inverse };
}
