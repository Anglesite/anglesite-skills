// Heuristic Props extraction from Astro frontmatter TypeScript. Deliberately
// regex-based (no TS compiler in the container): supports `interface Props`
// or `type Props = { ... }` with one `name?: type;` member per line, and
// defaults from `const { name = value } = Astro.props`. Anything fancier
// yields [] — the editor treats that as "no knobs", never an error.
export function parseProps(frontmatterSource) {
  const block = frontmatterSource.match(/(?:interface\s+Props|type\s+Props\s*=)\s*\{([\s\S]*?)\n\}/);
  if (!block) return [];
  const props = [];
  for (const line of block[1].split("\n")) {
    const m = line.match(/^\s*(\w+)(\?)?\s*:\s*([^;]+);?\s*(?:\/\/.*)?$/);
    if (m) props.push({ name: m[1], type: m[3].trim(), optional: Boolean(m[2]), default: null });
  }
  const destructure = frontmatterSource.match(/const\s*\{([\s\S]*?)\}\s*=\s*Astro\.props/);
  if (destructure) {
    for (const part of splitTopLevel(destructure[1])) {
      const dm = part.match(/^\s*(\w+)\s*=/);
      if (!dm) continue;
      const prop = props.find((p) => p.name === dm[1]);
      if (prop) prop.default = destructureDefault(part);
    }
  }
  return props;
}

// Split the destructure body on commas at bracket depth zero, outside string
// literals, so defaults like ["a", "b"] or { x: 1, y: 2 } survive whole.
function splitTopLevel(source) {
  return splitTopLevelSpans(source).map(([start, end]) => source.slice(start, end));
}

/** Like `splitTopLevel`, but returns each part's `[start, end)` offsets in `source` — the
 *  `set-props-interface` writer (component-frontmatter-edit.mjs) edits parts in place. */
export function splitTopLevelSpans(source) {
  const spans = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (ch === "," && depth === 0) {
      spans.push([start, i]);
      start = i + 1;
    }
  }
  spans.push([start, source.length]);
  return spans;
}

/** The default `parseProps` reports for one destructure part: the value of a plain
 *  `name = value` part, or `null` (no default, an aliased `name: alias = value` part, or a
 *  value with unbalanced brackets or quotes). Shared with the writer so it changes a default
 *  only when the requested one differs from what the reader showed. */
export function destructureDefault(part) {
  const dm = part.match(/^\s*(\w+)\s*=\s*(.+?)\s*$/s);
  if (!dm) return null;
  const value = dm[2].trim();
  return isBalanced(value) ? value : null;
}

// A malformed destructure (mid-edit in the live Component Editor) can leave a
// part with unclosed brackets or quotes; splitTopLevel then can't tell where
// the value ends, so the chunk is garbage. Prefer default: null over trusting
// it — the module contract is "unknown, never wrong".
function isBalanced(value) {
  const pairs = { "(": ")", "[": "]", "{": "}" };
  const open = [];
  let quote = null;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (pairs[ch]) open.push(pairs[ch]);
    else if (Object.values(pairs).includes(ch) && open.pop() !== ch) return false;
  }
  return open.length === 0 && quote === null;
}

// Write-side counterpart to `parseProps`, for the `set-props-interface` op
// (component-frontmatter-edit.mjs). Regex/string codegen only — same
// "no TS compiler in the container" discipline as the read side above.
// `props` is the same `{name, type, optional, default}[]` shape `parseProps`
// returns, so `parseProps(generatePropsInterface(p) + "\n" + generatePropsDestructure(p))`
// round-trips (module the destructure emitting property-shorthand names).

/** The `interface Props {...}` block text, or `null` for an empty props array
 *  (meaning: no Props interface at all). */
export function generatePropsInterface(props) {
  if (!Array.isArray(props) || props.length === 0) return null;
  const lines = props.map((p) => `  ${p.name}${p.optional ? "?" : ""}: ${p.type};`);
  return `interface Props {\n${lines.join("\n")}\n}`;
}

/** The `const { ... } = Astro.props;` destructure line, or `null` for an
 *  empty props array. Every prop is destructured (not just ones with
 *  defaults) so the frontmatter has bindings to reference by name. */
export function generatePropsDestructure(props) {
  if (!Array.isArray(props) || props.length === 0) return null;
  const parts = props.map((p) => (p.default != null && p.default !== "" ? `${p.name} = ${p.default}` : p.name));
  return `const { ${parts.join(", ")} } = Astro.props;`;
}
