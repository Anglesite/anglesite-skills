import { parse as parseCss, generate, walk } from "css-tree";
import { offsetFromLineColumn } from "./component-node-index.mjs";

function span(loc, baseOffset) {
  if (!loc) return [null, null];
  return [baseOffset + loc.start.offset, baseOffset + loc.end.offset];
}

/** A declaration with no semicolon takes the white space after it into its `loc`. Leave that out,
 *  so an edit of the value keeps the space or the line break before "}". */
function trimmedSpan(loc, cssText, baseOffset) {
  if (!loc) return [null, null];
  let end = loc.end.offset;
  while (end > loc.start.offset && /\s/.test(cssText[end - 1])) end--;
  return [baseOffset + loc.start.offset, baseOffset + end];
}

/**
 * Span-precise CSS rule index for a raw CSS string, given the byte offset that string starts
 * at within its owning file (0 for a whole standalone .css file). Shared by `indexCssRules`
 * (Astro <style> elements, below) and `design-token-edit.mjs` (global.css's top-level :root)
 * so both agree byte-for-byte on rule/declaration identity via the same css-tree walk —
 * selector text alone is not reliable (css-tree's generate() re-serializes and can normalize
 * whitespace/quoting away from the source).
 *
 * Each rule also says where it applies, so an editor can show a condition or a layer instead of
 * taking the rule for an unconditional one:
 * - `atRules`: the at-rules around it, outermost first, as `{ name, prelude }` (`media`,
 *   `supports`, `container`, `layer`, …). `media` is the innermost one when that is a media query.
 * - `parents`: the selectors of the rules that it is nested in, outermost first. A nested at-rule
 *   with declarations of its own is a rule with the selector `&` and no `preludeSpan`.
 * Both are left out when they are empty.
 */
export function walkCssRules(cssText, baseOffset) {
  let cssAst;
  try {
    cssAst = parseCss(cssText, { positions: true, parseValue: false, parseAtrulePrelude: false });
  } catch {
    return []; // unparseable CSS: styles stay empty; template/props still usable
  }

  const rules = [];
  // The at-rules and the parent rules around the node that `walk` is at, outermost first.
  // css-tree's own `this.atrule`/`this.rule` give only the innermost one of each.
  const atRules = [];
  const parents = [];

  const inKeyframes = () => /keyframes$/i.test(atRules.at(-1)?.name ?? "");

  const add = (node, selector, preludeSpan) => {
    const inner = atRules.at(-1);
    const declarations = [];
    node.block.children.forEach((decl) => {
      if (decl.type !== "Declaration") return;
      declarations.push({
        property: decl.property,
        value: generate(decl.value).trim(),
        // `true`, or the word after "!" when it is another one (`!ie`). Left out when there is none.
        ...(decl.important ? { important: decl.important } : {}),
        span: trimmedSpan(decl.loc, cssText, baseOffset),
      });
    });
    const blockSpan = span(node.block.loc, baseOffset);
    rules.push({
      selector,
      preludeSpan,
      media: inner?.name === "media" && inner.prelude ? inner.prelude : null,
      ...(atRules.length ? { atRules: [...atRules] } : {}),
      ...(parents.length ? { parents: [...parents] } : {}),
      span: span(node.loc, baseOffset),
      blockInner: [blockSpan[0] + 1, blockSpan[1] - 1],
      declarations,
    });
  };

  walk(cssAst, {
    enter(node) {
      if (node.type === "Rule") {
        // The steps of `@keyframes` (`from`, `50%`) parse as rules, but they select no element.
        if (!inKeyframes()) add(node, generate(node.prelude), span(node.prelude.loc, baseOffset));
      } else if (node.type === "Atrule" && node.block) {
        atRules.push({ name: node.name, prelude: node.prelude ? generate(node.prelude).trim() : "" });
        // `.card { @media (…) { padding: 0 } }`: the declarations belong to the rule around it.
        if (parents.length && node.block.children.some((child) => child.type === "Declaration")) {
          add(node, "&", null);
        }
      }
      if (node.type === "Rule" && !inKeyframes()) parents.push(generate(node.prelude));
    },
    leave(node) {
      if (node.type === "Atrule" && node.block) atRules.pop();
      else if (node.type === "Rule" && !inKeyframes()) parents.pop();
    },
  });
  return rules;
}

/**
 * Span-precise CSS rule index for one <style> element. Shared by the
 * read-only component model (component-model.mjs) and the write-side
 * resolver (component-style-edit.mjs) so both agree byte-for-byte on rule
 * identity — selector text alone is not reliable (css-tree's generate()
 * re-serializes and can normalize whitespace/quoting away from the source).
 *
 * `lineStarts` (from component-node-index.mjs's `buildLineStarts(source)`) is
 * required, not optional: @astrojs/compiler@4.0.0 reports `position.*.offset`
 * as a UTF-8 byte offset, not a JS-string (UTF-16) index, so it can't be used
 * directly as `baseOffset` — any multi-byte-UTF-8 character earlier in the
 * source (emoji, accented Latin, CJK, etc.) would silently corrupt every rule
 * and declaration span this function returns. `.line`/`.column` are reliable
 * in UTF-16 terms, so `baseOffset` is derived from those instead — the same
 * approach component-node-index.mjs and component-model.mjs already use for
 * template/frontmatter/clientScript spans.
 */
export function indexCssRules(styleElement, lineStarts) {
  const lang = (styleElement.attributes ?? []).find((a) => a.name === "lang")?.value;
  if (lang && lang.trim().toLowerCase() !== "css") return []; // scss/less etc.: css-tree error-recovery emits garbage rows
  const textChild = (styleElement.children ?? []).find((c) => c.type === "text");
  if (!textChild?.value) return [];
  const baseOffset = offsetFromLineColumn(lineStarts, textChild.position?.start) ?? 0;
  return walkCssRules(textChild.value, baseOffset);
}
