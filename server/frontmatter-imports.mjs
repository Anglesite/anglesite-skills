// Regex-based frontmatter import add/remove — deliberately no TS parser in
// the container, same discipline as props-interface.mjs's parseProps.
// Only default imports (`import X from "...";`) are modeled: that's the only
// shape Astro component usage generates (`import Badge from "./Badge.astro"`).

// The second alternative finds an import that shares its line with the one before it
// (`import A from "a";import B from "b";`). `ensureImport` wrote pages like that before
// Anglesite/Anglesite#2831, and an import that isn't found here is added a second time.
const IMPORT_LINE_RE = /(?:^|(?<=^import[^\n]*["'];))import\s+(\w+)\s+from\s+["']([^"']+)["'];?\r?\n?/gm;

/** Default-import lines only — named/namespace imports are left alone (never a component). */
export function parseImports(frontmatterSource) {
  const imports = [];
  let m;
  IMPORT_LINE_RE.lastIndex = 0;
  while ((m = IMPORT_LINE_RE.exec(frontmatterSource)) !== null) {
    imports.push({ localName: m[1], specifier: m[2], span: [m.index, m.index + m[0].length] });
  }
  return imports;
}

export function ensureImport(frontmatterSource, { localName, specifier }) {
  const imports = parseImports(frontmatterSource);
  if (imports.some((i) => i.specifier === specifier)) {
    return { source: frontmatterSource, added: false };
  }
  const line = `import ${localName} from "${specifier}";\n`;
  if (imports.length > 0) {
    const insertAt = imports[imports.length - 1].span[1];
    if (frontmatterSource[insertAt - 1] !== "\n") {
      // The last import is the end of the frontmatter, so its line has no break of its own.
      const newline = frontmatterSource.includes("\r\n") ? "\r\n" : "\n";
      return {
        source: frontmatterSource.slice(0, insertAt) + newline + line.trimEnd() + frontmatterSource.slice(insertAt),
        added: true,
      };
    }
    return {
      source: frontmatterSource.slice(0, insertAt) + line + frontmatterSource.slice(insertAt),
      added: true,
    };
  }
  // No existing imports: insert right after the frontmatter's leading newline (or at the very
  // start if the frontmatter source doesn't begin with one), so it lands as the first statement.
  const insertAt = frontmatterSource.startsWith("\n") ? 1 : 0;
  return {
    source: frontmatterSource.slice(0, insertAt) + line + frontmatterSource.slice(insertAt),
    added: true,
  };
}

export function pruneImportIfUnused(frontmatterSource, templateSourceAfterEdit, localName) {
  const imports = parseImports(frontmatterSource);
  const target = imports.find((i) => i.localName === localName);
  if (!target) return { source: frontmatterSource, removed: false };
  const stillUsed = new RegExp(`<${localName}\\b`).test(templateSourceAfterEdit);
  if (stillUsed) return { source: frontmatterSource, removed: false };
  let [start, end] = target.span;
  const startsLine = start === 0 || frontmatterSource[start - 1] === "\n";
  const endsLine = frontmatterSource[end - 1] === "\n";
  // Take exactly one line break along: the import's own, or the one before it when it is the last
  // line. An import that shares its line with another leaves that line's break alone.
  if (!startsLine && endsLine) end -= frontmatterSource[end - 2] === "\r" ? 2 : 1;
  if (startsLine && !endsLine && start > 0) start -= frontmatterSource[start - 2] === "\r" ? 2 : 1;
  return {
    source: frontmatterSource.slice(0, start) + frontmatterSource.slice(end),
    removed: true,
  };
}
