// `editText` — rich-text run editing for .astro template elements (WYSIWYG in-canvas text
// editing). Replaces an element's inner content with re-serialized "honest" inline HTML:
// strong/em/code/a href, nested in a fixed order so round-tripping the same runs is
// byte-identical. Deliberately does NOT touch Markdoc/markdown content-collection body text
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
const ENTITY_OR_SPECIAL = /&(?:#[0-9]+;|#[xX][0-9a-fA-F]+;|[a-zA-Z][a-zA-Z0-9]*;)|[&<>]/g;

function escapeText(s) {
  return String(s).replace(ENTITY_OR_SPECIAL, (m) => {
    if (m.length > 1) return m; // a well-formed character reference — pass through untouched
    return m === "&" ? "&amp;" : m === "<" ? "&lt;" : "&gt;";
  });
}

const MARK_TAGS = { strong: "strong", em: "em", code: "code" };

/** Serializes runs into the small honest inline set the spec allows (§4): strong, em, code,
 *  link. Marks nest in a fixed, deterministic order (code innermost) so round-tripping the
 *  same runs always produces byte-identical markup — required for the golden tests in Task 8. */
function serializeRuns(runs) {
  return runs
    .map(({ text, marks = [], href }) => {
      let out = escapeText(text);
      for (const mark of ["code", "em", "strong"]) {
        if (marks.includes(mark)) out = `<${MARK_TAGS[mark]}>${out}</${MARK_TAGS[mark]}>`;
      }
      if (href !== undefined) out = `<a href="${escapeAttr(href)}">${out}</a>`;
      return out;
    })
    .join("");
}

function unescapeText(s) {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

// Inverts escapeAttr (component-structure-edit.mjs): that escapes "&" first, then '"', so
// undoing it runs in the opposite order — unescape "&quot;" back to '"' first, THEN "&amp;"
// back to "&" — otherwise a literal "&quot;" that was itself escaped from a source "&amp;quot;"
// would double-unescape.
function unescapeAttr(s) {
  return s.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

// True when `s` contains an HTML character reference `unescapeText` doesn't fully reverse — any
// named or numeric reference other than `&lt;`/`&gt;`/`&amp;`. The node's ORIGINAL inner HTML is
// whatever a site author (or a prior hand-edit) wrote — it can carry ANY entity: `&nbsp;`,
// `&mdash;`, `&hellip;`, `&copy;`, numeric refs, etc. Decoding only the three `unescapeText`
// knows and leaving the rest untouched would smuggle a literal "&" into the reconstructed run's
// `text`, which `escapeText` then re-escapes into `&amp;name;` on write-back — silent corruption.
// `parseHonestRuns` keeps a text segment matching this raw instead of decoding it.
function hasUnrecoverableEntity(s) {
  return /&(?!lt;|gt;|amp;)(?:#[0-9]+;|#[xX][0-9a-fA-F]+;|[a-zA-Z][a-zA-Z0-9]*;)/.test(s);
}

// One honest-markup tag at the start of a string: exactly the tags `serializeRuns` writes —
// `<strong>`/`<em>`/`<code>` (open or close, no attributes) and `<a href="…">` / `</a>` (href
// only, double-quoted, as `escapeAttr` writes it).
const HONEST_TAG = /^(?:<(\/?)(strong|em|code)>|<a href="([^"<>]*)">|(<\/a>))/;
const MARK_ORDER = ["strong", "em", "code"];

/** Parses an element's ORIGINAL inner HTML into runs, or returns `null` when the content holds
 *  anything runs cannot represent (#2361): a child element or component other than the honest
 *  set, an attribute other than a lone `href` on `<a>`, an Astro `{expression}`, an HTML comment,
 *  a `<br>`, or mismatched/unclosed tags. `null` means `editText` must refuse: replacing that
 *  content with re-serialized runs would delete it, and the undo inverse could not restore it.
 *
 *  For content that parses, the runs carry every mark and href, so the inverse is exact (multi-run
 *  content included). Re-serializing them can still differ from the original bytes only in
 *  canonical form — mark nesting order (`serializeRuns` always nests strong > em > code), a bare
 *  `&`/`>` written as an entity — never in content.
 *
 *  Text entity handling is unchanged from the earlier best-effort parser: a text segment is
 *  decoded through `unescapeText` only when it holds no entity that table can't reverse
 *  (`hasUnrecoverableEntity`); otherwise it stays raw, and `escapeText`'s entity passthrough
 *  writes it back byte-for-byte. */
function parseHonestRuns(innerHtml) {
  // In Astro template text, `{` always opens an expression (and `}` closes one).
  if (/[{}]/.test(innerHtml)) return null;
  const runs = [];
  const stack = []; // open tags, innermost last: "strong" | "em" | "code" | "a"
  let href;
  let text = "";
  const flush = () => {
    if (!text) return;
    const decoded = hasUnrecoverableEntity(text) ? text : unescapeText(text);
    const marks = MARK_ORDER.filter((m) => stack.includes(m));
    runs.push({ text: decoded, marks, ...(href !== undefined ? { href } : {}) });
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
    const [whole, closing, mark, openHref, closeA] = m;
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
    }
    i = lt + whole.length;
  }
  flush();
  if (stack.length > 0) return null;
  return runs.length > 0 ? runs : [{ text: "", marks: [] }];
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
  const tagInfo = scanTagOpen(source, outer[0]);
  if (!tagInfo) return refuse("no-match", "could not resolve the element's opening tag");
  const openEnd = tagInfo.end;
  const closeStart = source.lastIndexOf("<", outer[1] - 1);
  // Also refuses cleanly for a self-closing/void element (e.g. `<img ... />`, `<br>`) — there's
  // no real close tag to search for, so `closeStart` lands back at (or before) `outer[0]`,
  // which is always < `openEnd`.
  if (closeStart < openEnd) return refuse("no-match", "could not resolve the element's inner-content boundary");

  const originalInner = source.slice(openEnd, closeStart);
  // #2361: never rewrite markup the runs model can't hold. Replacing it would delete it, and the
  // inverse could not bring it back.
  const originalRuns = parseHonestRuns(originalInner);
  if (!originalRuns) {
    return refuse(
      "unsupported-content",
      "the element holds markup editText cannot represent (a child component or element outside strong/em/code/a, an attribute other than a lone href, an {expression}, a comment, or a <br>) — refusing rather than deleting it",
    );
  }
  const inverse = { op: "editText", component: { path: relPath, textNodeId, runs: originalRuns } };
  const replacement = serializeRuns(runs);
  return { file: relPath, range: { start: openEnd, end: closeStart }, replacement, inverse };
}
