import { readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { parse } from "@astrojs/compiler";
import { fileVersion } from "./file-version.mjs";
import { indexCssRules } from "./css-rule-index.mjs";
import { buildLineStarts, offsetFromLineColumn } from "./component-node-index.mjs";

/**
 * Write-side resolver for the four Component Editor style ops
 * (set-style-property, remove-style-property, set-rule-selector,
 * add-style-rule). Re-indexes the target .astro file's <style> block(s)
 * fresh from disk via `indexCssRules` (Task 2) and turns the requested op
 * into a precise byte-range splice — the same `{file, range, replacement}`
 * shape every other resolver in `patcher.mjs` produces.
 */

function refuse(reason, detail) {
  return { refused: true, reason, detail };
}

export async function resolveComponentStyle(projectRoot, edit) {
  const { component } = edit;
  if (!component || typeof component !== "object") {
    return refuse("invalid-input", "component payload is required for this op");
  }
  const { path: relPath, baseVersion, ruleSpan, property, value, selector, media, declarations } = component;

  if (typeof relPath !== "string" || !relPath.endsWith(".astro") || normalize(relPath).startsWith("..") || relPath.startsWith("/")) {
    return refuse("invalid-input", `not a project-relative .astro path: ${relPath}`);
  }

  const absPath = join(projectRoot, relPath);
  let source;
  try {
    source = readFileSync(absPath, "utf-8");
  } catch (err) {
    return refuse("read-failed", `read ${relPath}: ${err.message}`);
  }

  if (fileVersion(source) !== baseVersion) {
    return refuse("stale", `${relPath} changed since the model was fetched`);
  }

  let ast;
  try {
    ({ ast } = await parse(source, { position: true }));
  } catch (err) {
    return refuse("parse-failed", `parse ${relPath}: ${err.message}`);
  }

  const lineStarts = buildLineStarts(source);
  const styleElements = [];
  collectStyleElements(ast, styleElements);
  const rules = styleElements.flatMap((el) => indexCssRules(el, lineStarts));

  switch (edit.op) {
    case "set-style-property":
      return applySetStyleProperty(relPath, source, rules, ruleSpan, property, value);
    case "remove-style-property":
      return applyRemoveStyleProperty(relPath, source, rules, ruleSpan, property);
    case "set-rule-selector":
      return applySetRuleSelector(relPath, rules, ruleSpan, selector);
    case "add-style-rule":
      return applyAddStyleRule(relPath, source, styleElements, selector, media, declarations, lineStarts);
    default:
      return refuse("invalid-input", `unsupported component-style op: ${edit.op}`);
  }
}

function collectStyleElements(node, out) {
  if (node.type === "element" && node.name === "style") out.push(node);
  for (const child of node.children ?? []) collectStyleElements(child, out);
}

function findRule(rules, ruleSpan) {
  if (!Array.isArray(ruleSpan) || ruleSpan.length !== 2) return undefined;
  return rules.find((r) => r.span[0] === ruleSpan[0] && r.span[1] === ruleSpan[1]);
}

function applySetStyleProperty(file, source, rules, ruleSpan, property, value) {
  if (typeof property !== "string" || typeof value !== "string") {
    return refuse("invalid-input", "set-style-property requires component.property and component.value");
  }
  const rule = findRule(rules, ruleSpan);
  if (!rule) return refuse("no-match", "no rule found at the given span — the file may have changed");

  const existing = rule.declarations.find((d) => d.property === property);
  if (existing) {
    return { file, range: { start: existing.span[0], end: existing.span[1] }, replacement: `${property}: ${value}` };
  }
  return { file, ...newDeclarationPlacement(source, rule, `${property}: ${value};`) };
}

// Where and how to add a new declaration so the rule keeps its layout (#2362). After the last
// declaration: on its own line at that declaration's indentation when it starts its own line
// (after any trailing comment on that line, so the comment stays with its own declaration),
// else on the same line. An empty block falls back to one indented line inside the braces.
function newDeclarationPlacement(source, rule, decl) {
  const last = rule.declarations.at(-1);
  if (last) {
    let at = last.span[1];
    // A declaration with no semicolon can carry trailing whitespace in its span.
    while (at > last.span[0] && /\s/.test(source[at - 1])) at--;
    let prefix = "";
    const semi = /^[ \t]*;/.exec(source.slice(at));
    if (semi) at += semi[0].length;
    else prefix = ";"; // the last declaration had no semicolon: add one before ours
    const indent = ownLineIndent(source, last.span[0]);
    if (indent !== null) {
      // Keep a trailing `/* comment */` (or spaces) on the last declaration's line.
      const rest = /^[ \t]*(?:\/\*[^\n]*?\*\/[ \t]*)*(?=\r?\n)/.exec(source.slice(at));
      if (rest) return { range: { start: at + rest[0].length, end: at + rest[0].length }, replacement: `${prefix}\n${indent}${decl}` };
      return { range: { start: at, end: at }, replacement: `${prefix}\n${indent}${decl}` };
    }
    return { range: { start: at, end: at }, replacement: `${prefix} ${decl}` };
  }
  const [innerStart, innerEnd] = rule.blockInner;
  const ruleIndent = ownLineIndent(source, rule.span[0]) ?? "";
  return { range: { start: innerStart, end: innerEnd }, replacement: `\n${ruleIndent}  ${decl}\n${ruleIndent}` };
}

// The indentation in front of `offset` when only spaces/tabs separate it from a preceding
// newline; `null` when something else shares the line.
function ownLineIndent(source, offset) {
  let i = offset;
  while (i > 0 && (source[i - 1] === " " || source[i - 1] === "\t")) i--;
  return i > 0 && source[i - 1] === "\n" ? source.slice(i, offset) : null;
}

function applyRemoveStyleProperty(file, source, rules, ruleSpan, property) {
  if (typeof property !== "string") {
    return refuse("invalid-input", "remove-style-property requires component.property");
  }
  const rule = findRule(rules, ruleSpan);
  if (!rule) return refuse("no-match", "no rule found at the given span — the file may have changed");

  const decl = rule.declarations.find((d) => d.property === property);
  if (!decl) return refuse("no-match", `no declaration for property "${property}" on this rule`);

  // Extend the end past a trailing separator: consume one ";" if present
  // (the last declaration in a block has no trailing ";", so don't eat "}").
  let end = decl.span[1];
  while (end < source.length && source[end] !== ";" && source[end] !== "}") end++;
  if (source[end] === ";") end++;

  // Trim leading horizontal whitespace back to (but not past) a preceding
  // newline, then also swallow that one newline so removing a declaration
  // doesn't leave a blank line behind. Only trims a single line's worth of
  // indentation — a rule's block is always indented on its own line in the
  // sources this resolver targets.
  let start = decl.span[0];
  while (start > 0 && (source[start - 1] === " " || source[start - 1] === "\t")) start--;
  if (start > 0 && source[start - 1] === "\n") start--;

  return { file, range: { start, end }, replacement: "" };
}

function applySetRuleSelector(file, rules, ruleSpan, selector) {
  if (typeof selector !== "string" || selector.trim() === "") {
    return refuse("invalid-input", "set-rule-selector requires a non-empty component.selector");
  }
  const rule = findRule(rules, ruleSpan);
  if (!rule) return refuse("no-match", "no rule found at the given span — the file may have changed");

  return { file, range: { start: rule.preludeSpan[0], end: rule.preludeSpan[1] }, replacement: selector };
}

function applyAddStyleRule(file, source, styleElements, selector, media, declarations, lineStarts) {
  if (typeof selector !== "string" || selector.trim() === "") {
    return refuse("invalid-input", "add-style-rule requires a non-empty component.selector");
  }
  const decls = Array.isArray(declarations) ? declarations : [];
  const body = decls.map((d) => `  ${d.property}: ${d.value};`).join("\n");
  const rule = media
    ? `@media ${media} {\n  ${selector} {\n${body ? body.split("\n").map((l) => "  " + l).join("\n") + "\n" : ""}  }\n}`
    : `${selector} {\n${body ? body + "\n" : ""}}`;

  const lastStyle = styleElements[styleElements.length - 1];
  if (!lastStyle) {
    return { file, range: { start: source.length, end: source.length }, replacement: `\n<style>\n${rule}\n</style>\n` };
  }
  const insertAt = styleInsertionPoint(lastStyle, source, lineStarts);
  return { file, range: { start: insertAt, end: insertAt }, replacement: `\n\n${rule}` };
}

/**
 * Where to splice a new rule into an existing <style> element: right before
 * its closing tag. Normally that's the text child's end offset — but a
 * genuinely empty `<style></style>` has no text child at all, and the style
 * element's own end position is the offset *after* `</style>`, not before
 * it. Falling back to that would splice the new rule outside the style
 * element (rendered as literal page text, not CSS). Instead, derive the
 * pre-closing-tag offset from the closing tag's own length, verified against
 * the source so a malformed/unexpected shape still degrades to the (safe, if
 * imprecise) end-of-element offset rather than guessing wrong.
 *
 * Every offset here is derived from `lineStarts` (line/column), never from
 * the compiler's `.offset` — see the note in css-rule-index.mjs: `.offset`
 * is a UTF-8 byte offset, not a JS-string index, so an emoji or other
 * multi-byte-UTF-8 character earlier in the source would silently splice
 * the new rule at the wrong position.
 */
function styleInsertionPoint(styleEl, source, lineStarts) {
  const textChild = (styleEl.children ?? []).find((c) => c.type === "text");
  const textEnd = offsetFromLineColumn(lineStarts, textChild?.position?.end);
  if (textEnd != null) return textEnd;
  const closeTag = `</${styleEl.name}>`;
  const elEnd = offsetFromLineColumn(lineStarts, styleEl.position?.end);
  const candidate = elEnd - closeTag.length;
  if (source.slice(candidate, elEnd) === closeTag) return candidate;
  return elEnd;
}
