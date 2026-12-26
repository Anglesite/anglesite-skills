import { readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { parse } from "@astrojs/compiler";
import { fileVersion } from "./file-version.mjs";
import { buildLineStarts, offsetFromLineColumn } from "./component-node-index.mjs";
import { generatePropsInterface, generatePropsDestructure, parseProps, splitTopLevelSpans, destructureDefault } from "./props-interface.mjs";
import { parseImports } from "./frontmatter-imports.mjs";

/**
 * Write-side resolver for the two Component Editor "Props & code" ops
 * (set-props-interface, set-script-zone). Mirrors component-style-edit.mjs's
 * shape: read fresh from disk, check `baseVersion`, turn the requested op
 * into a precise byte-range splice.
 */

function refuse(reason, detail) {
  return { refused: true, reason, detail };
}

function validPath(relPath) {
  return typeof relPath === "string" && relPath.endsWith(".astro") && !normalize(relPath).startsWith("..") && !relPath.startsWith("/");
}

// Matches the block `parseProps` (props-interface.mjs) locates for reading.
const PROPS_INTERFACE_RE = /(?:interface\s+Props|type\s+Props\s*=)\s*\{[\s\S]*?\n\}/;
const PROPS_DESTRUCTURE_RE = /const\s*\{[\s\S]*?\}\s*=\s*Astro\.props;?/;
const FRONTMATTER_RE = /^(---\r?\n)([\s\S]*?)(\r?\n---)/;

export async function resolveComponentFrontmatter(projectRoot, edit) {
  const { component } = edit;
  if (!component || typeof component !== "object") {
    return refuse("invalid-input", "component payload is required for this op");
  }
  const { path: relPath, baseVersion } = component;
  if (!validPath(relPath)) {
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

  switch (edit.op) {
    case "set-props-interface":
      return applySetPropsInterface(relPath, source, component);
    case "set-script-zone":
      return applySetScriptZone(relPath, source, component);
    default:
      return refuse("invalid-input", `unsupported component-frontmatter op: ${edit.op}`);
  }
}

function applySetPropsInterface(file, source, component) {
  const { props } = component;
  if (!Array.isArray(props)) {
    return refuse("invalid-input", "set-props-interface requires component.props (array)");
  }
  for (const p of props) {
    if (!p || typeof p !== "object" || typeof p.name !== "string" || typeof p.type !== "string" || typeof p.optional !== "boolean") {
      return refuse("invalid-input", "each prop requires name (string), type (string), and optional (boolean)");
    }
  }

  const newInterface = generatePropsInterface(props);
  const newDestructure = generatePropsDestructure(props);
  const fmMatch = source.match(FRONTMATTER_RE);

  if (!fmMatch) {
    if (!newInterface) {
      return refuse("no-match", "component has no frontmatter and no props to add");
    }
    const block = [newInterface, newDestructure].filter(Boolean).join("\n");
    return { file, range: { start: 0, end: 0 }, replacement: `---\n${block}\n---\n` };
  }

  const [, open, fmBody] = fmMatch;
  const fmBodyStart = fmMatch.index + open.length;

  // The props the Props form showed — the writer changes only what differs from them (#2362).
  const shownNames = new Set(parseProps(fmBody).map((p) => p.name));
  let newBody = replacePropsInterfaceBlock(fmBody, newInterface, props);
  newBody = replacePropsDestructure(newBody, newDestructure, props, shownNames);

  return { file, range: { start: fmBodyStart, end: fmBodyStart + fmBody.length }, replacement: newBody };
}

function replacePropsInterfaceBlock(fmBody, newInterface, props) {
  const match = fmBody.match(PROPS_INTERFACE_RE);
  if (match) {
    if (!newInterface) {
      let end = match.index + match[0].length;
      if (fmBody[end] === "\n") end++;
      return fmBody.slice(0, match.index) + fmBody.slice(end);
    }
    return fmBody.slice(0, match.index) + editPropsInterface(match[0], props) + fmBody.slice(match.index + match[0].length);
  }
  if (!newInterface) return fmBody;
  // No existing interface — insert after the last import (mirrors ensureImport's
  // placement convention), or at the top of the frontmatter body if there are none.
  const imports = parseImports(fmBody);
  const insertAt = imports.length > 0 ? imports[imports.length - 1].span[1] : fmBody.startsWith("\n") ? 1 : 0;
  if (imports.length > 0 && fmBody[insertAt - 1] !== "\n") {
    // The last import is the end of the frontmatter, so its line has no break of its own.
    return fmBody.slice(0, insertAt) + "\n" + newInterface + fmBody.slice(insertAt);
  }
  return fmBody.slice(0, insertAt) + newInterface + "\n" + fmBody.slice(insertAt);
}

function replacePropsDestructure(fmBody, newDestructure, props, shownNames) {
  const match = fmBody.match(PROPS_DESTRUCTURE_RE);
  if (match) {
    if (!newDestructure) {
      let end = match.index + match[0].length;
      if (fmBody[end] === "\n") end++;
      return fmBody.slice(0, match.index) + fmBody.slice(end);
    }
    return fmBody.slice(0, match.index) + editPropsDestructure(match[0], props, shownNames) + fmBody.slice(match.index + match[0].length);
  }
  if (!newDestructure) return fmBody;
  // No existing destructure — insert right after the Props interface block when present
  // (the natural place a hand-written destructure would sit), else at the end of the body.
  const ifaceMatch = fmBody.match(PROPS_INTERFACE_RE);
  if (ifaceMatch) {
    let insertAt = ifaceMatch.index + ifaceMatch[0].length;
    if (fmBody[insertAt] === "\n") insertAt++;
    return fmBody.slice(0, insertAt) + newDestructure + "\n" + fmBody.slice(insertAt);
  }
  const trimmedEnd = fmBody.replace(/\s+$/, "").length;
  return fmBody.slice(0, trimmedEnd) + (trimmedEnd > 0 ? "\n" : "") + newDestructure + fmBody.slice(trimmedEnd);
}

// Minimal edits to an existing Props block (#2362). The Props form sends the whole props
// array, but an owner who changed one prop expects one changed line: the block's doc
// comments, indentation, semicolon style, member order and any line the reader doesn't
// model all stay as written. Only a member whose name, `?` or type differs from what
// `parseProps` read is touched; a removed prop takes its own doc comment with it; a new
// prop goes on its own line after the last member, laid out like the others.

// Same member shape `parseProps` reads, with the parts split out so one can be replaced.
// Group 5 is greedy exactly like the reader's type group, so "the type" means the same
// text on both sides.
const MEMBER_RE = /^(\s*)(\w+)(\?)?(\s*:\s*)([^;]+)(;?\s*(?:\/\/.*)?)$/;
const DOC_COMMENT_RE = /^\s*(?:\/\*|\*|\/\/)/;

function editPropsInterface(block, props) {
  const open = block.indexOf("{") + 1;
  const close = block.length - 1; // PROPS_INTERFACE_RE ends at "\n}"
  // lines[0] is the rest of the `{` line; the last entry is the empty start of the `}` line.
  const lines = block.slice(open, close).split("\n");
  const members = new Map();
  for (let i = 1; i < lines.length - 1; i++) {
    const m = lines[i].match(MEMBER_RE);
    if (m) members.set(m[2], { index: i, m });
  }
  const wanted = new Map(props.map((p) => [p.name, p]));
  const first = members.values().next().value;
  const indent = first ? first.m[1] : "  ";
  const semicolon = first && !first.m[6].startsWith(";") ? "" : ";";

  const drop = new Set();
  for (const [name, { index, m }] of members) {
    const prop = wanted.get(name);
    if (!prop) {
      drop.add(index);
      for (let j = index - 1; j >= 1 && DOC_COMMENT_RE.test(lines[j]) && !MEMBER_RE.test(lines[j]); j--) drop.add(j);
      continue;
    }
    const [, lead, , mark, sep, typeText, tail] = m;
    const typeLead = typeText.length - typeText.trimStart().length;
    const oldType = typeText.trim();
    const type = prop.type === oldType ? typeText : typeText.slice(0, typeLead) + prop.type + typeText.slice(typeLead + oldType.length);
    const optional = prop.optional === Boolean(mark) ? (mark ?? "") : prop.optional ? "?" : "";
    lines[index] = lead + name + optional + sep + type + tail;
  }

  const added = props.filter((p) => !members.has(p.name)).map((p) => `${indent}${p.name}${p.optional ? "?" : ""}: ${p.type}${semicolon}`);
  const lastMember = Math.max(0, ...[...members.values()].map((v) => v.index).filter((i) => !drop.has(i)));
  const insertAt = lastMember > 0 ? lastMember + 1 : lines.length - 1;
  const out = [];
  lines.forEach((line, i) => {
    if (i === insertAt) out.push(...added);
    if (!drop.has(i)) out.push(line);
  });
  return block.slice(0, open) + out.join("\n") + block.slice(close);
}

// The `const { ... } = Astro.props;` counterpart. Parts the form never showed (a rest
// element, a destructured name with no Props member) are never removed; a part's default
// changes only when the requested default differs from the one `parseProps` read.
function editPropsDestructure(statement, props, shownNames) {
  const open = statement.indexOf("{") + 1;
  const close = statement.search(/\}\s*=\s*Astro\.props;?$/);
  const inner = statement.slice(open, close);
  const parts = splitTopLevelSpans(inner)
    .map(([start, end]) => {
      const text = inner.slice(start, end);
      const s = start + (text.length - text.trimStart().length);
      const e = start + text.trimEnd().length;
      return { start: s, end: e, text: inner.slice(s, e) };
    })
    .filter((p) => p.text.length > 0);
  if (parts.length === 0) {
    return statement.slice(0, open) + " " + props.map(destructurePart).join(", ") + " " + statement.slice(close);
  }

  const wanted = new Map(props.map((p) => [p.name, p]));
  const keyOf = (text) => (text.startsWith("...") ? null : (text.match(/^(\w+)/)?.[1] ?? null));
  const present = new Set(parts.map((p) => keyOf(p.text)).filter(Boolean));
  const items = [];
  parts.forEach((part, i) => {
    const key = keyOf(part.text);
    const prop = key ? wanted.get(key) : undefined;
    if (key && !prop && shownNames.has(key)) return; // a prop the owner removed
    const text = prop ? withDefault(part.text, prop) : part.text;
    items.push({ text, sepAfter: i < parts.length - 1 ? inner.slice(part.end, parts[i + 1].start) : null, rest: part.text.startsWith("...") });
  });

  const leading = inner.slice(0, parts[0].start);
  const trailing = inner.slice(parts[parts.length - 1].end);
  const firstSep = parts.length > 1 ? inner.slice(parts[0].end, parts[1].start) : null;
  const sep = firstSep ?? (leading.includes("\n") ? "," + leading.slice(leading.lastIndexOf("\n")) : ", ");
  const added = props.filter((p) => !present.has(p.name)).map((p) => ({ text: destructurePart(p), sepAfter: null, rest: false }));
  const restAt = items.findIndex((it) => it.rest);
  items.splice(restAt === -1 ? items.length : restAt, 0, ...added);

  const body = items.map((it, i) => (i < items.length - 1 ? it.text + (it.sepAfter ?? sep) : it.text)).join("");
  return statement.slice(0, open) + leading + body + trailing + statement.slice(close);
}

function destructurePart(p) {
  return p.default != null && p.default !== "" ? `${p.name} = ${p.default}` : p.name;
}

// `part` with its default set to `prop.default` — unchanged when that is the default the
// reader reported, so an aliased `name: alias = value` or an unparsed default survives.
function withDefault(part, prop) {
  const wantedDefault = prop.default != null && prop.default !== "" ? prop.default : null;
  const shown = destructureDefault(part);
  if (wantedDefault === shown) return part;
  const eq = topLevelEquals(part);
  if (wantedDefault === null) return eq === -1 ? part : part.slice(0, eq).trimEnd();
  if (eq === -1) return `${part} = ${wantedDefault}`;
  const after = part.slice(eq + 1);
  return part.slice(0, eq + 1) + after.slice(0, after.length - after.trimStart().length) + wantedDefault;
}

function topLevelEquals(text) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (ch === "=" && depth === 0) return i;
  }
  return -1;
}

async function applySetScriptZone(file, source, component) {
  const { zone, source: newSource } = component;
  if (zone !== "frontmatter" && zone !== "client") {
    return refuse("invalid-input", 'set-script-zone requires component.zone to be "frontmatter" or "client"');
  }
  if (typeof newSource !== "string") {
    return refuse("invalid-input", "set-script-zone requires component.source (string)");
  }
  return zone === "frontmatter" ? applySetFrontmatterZone(file, source, newSource) : applySetClientScriptZone(file, source, newSource);
}

// The code-pane's "Props & Data" content is `get_component_model`'s `frontmatter.source` —
// `component-model.mjs`'s `fmNode.value` — so this MUST replace exactly that same span, not an
// independently-regex-derived one, or a verbatim no-op save would drift the file (e.g. gain a
// stray trailing newline each time). `fmNode.value` is the text strictly between the opening
// and closing `---` fences: parsing gives `fmNode.position.start/end` spanning the WHOLE
// `---\n...\n---` block (verified empirically — see component-model.test.ts's emoji-safety
// test), so the value's bounds are simply that span narrowed by exactly 3 characters (`---`'s
// literal length) on each side — independent of the fence's line-ending style, since the
// narrowing never has to find or count the newline itself.
async function applySetFrontmatterZone(file, source, newSource) {
  let ast;
  try {
    ({ ast } = await parse(source, { position: true }));
  } catch (err) {
    return refuse("parse-failed", `parse ${file}: ${err.message}`);
  }
  const fmNode = (ast.children ?? []).find((n) => n.type === "frontmatter");
  if (!fmNode) {
    return { file, range: { start: 0, end: 0 }, replacement: `---\n${newSource}\n---\n` };
  }
  const lineStarts = buildLineStarts(source);
  const fmStart = offsetFromLineColumn(lineStarts, fmNode.position?.start);
  const fmEnd = offsetFromLineColumn(lineStarts, fmNode.position?.end);
  if (fmStart == null || fmEnd == null) {
    return refuse("no-match", "could not resolve the frontmatter's source span");
  }
  return { file, range: { start: fmStart + 3, end: fmEnd - 3 }, replacement: newSource };
}

async function applySetClientScriptZone(file, source, newSource) {
  let ast;
  try {
    ({ ast } = await parse(source, { position: true }));
  } catch (err) {
    return refuse("parse-failed", `parse ${file}: ${err.message}`);
  }
  const lineStarts = buildLineStarts(source);
  const scriptElements = [];
  collectScriptElements(ast, scriptElements);
  const textNode = scriptElements.map((el) => (el.children ?? []).find((c) => c.type === "text")).find((t) => t?.value);

  if (textNode) {
    const start = offsetFromLineColumn(lineStarts, textNode.position?.start);
    const end = offsetFromLineColumn(lineStarts, textNode.position?.end);
    if (start == null || end == null) {
      return refuse("no-match", "could not resolve the client script's source span");
    }
    return { file, range: { start, end }, replacement: newSource };
  }

  // No existing non-empty client script — append a new <script> block, mirroring
  // add-style-rule's "create the container if absent" fallback in component-style-edit.mjs.
  return { file, range: { start: source.length, end: source.length }, replacement: `\n<script>\n${newSource}\n</script>\n` };
}

function collectScriptElements(node, out) {
  if (node.type === "element" && node.name === "script") out.push(node);
  for (const child of node.children ?? []) collectScriptElements(child, out);
}
