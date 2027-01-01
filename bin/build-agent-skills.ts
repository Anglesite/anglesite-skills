// Build spec-compliant Open Agent Skills (skills.sh / agentskills.io) from the
// Claude Code plugin sources in skills/.
//
// The plugin sources rely on plugin-specific machinery that the Agent Skills
// spec does not support:
//   - ${CLAUDE_PLUGIN_ROOT}/... references (no variable substitution in the spec)
//   - disable-model-invocation / user-invocable / argument-hint frontmatter
//   - cross-skill references to other SKILL.md files
//   - the plugin's namespace, which makes short skill names clear
//
// This transformer reads each skills/<name>/SKILL.md and emits a self-contained,
// spec-compliant skill into dist/agent-skills/skills/anglesite-<name>/ — leaving the plugin
// sources untouched so the Claude Code plugin keeps working (coexistence). CI
// mirrors dist/agent-skills/ into the Anglesite/agent-skills repo, which is what
// skills.sh and `npx skills add` install from.
//
// Usage:
//   pnpm tsx bin/build-agent-skills.ts               # build all skills
//   pnpm tsx bin/build-agent-skills.ts seo deploy    # build only the named skills
//   pnpm tsx bin/build-agent-skills.ts --out <dir>   # build somewhere else
//   pnpm tsx bin/build-agent-skills.ts --strict      # exit 1 on any warning
//
// See docs/decisions/ for context and docs/dev/agent-skills.md for the output
// contract.

import {
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  statSync,
  cpSync,
  rmSync,
} from "node:fs";
import { join, resolve, dirname, relative, sep } from "node:path";
import { SKILL_GROUPS, checkGroups, renderSkillsShConfig } from "./agent-skills-groups.ts";
import { FULLER_NAMES, exportName } from "./agent-skills-names.ts";

const PLUGIN_VAR = "${CLAUDE_PLUGIN_ROOT}";

/**
 * Stands in for the installed skill's own folder in commands. The plugin runs
 * commands from the site's folder with an absolute plugin path, but the spec
 * has no variable for a skill's path, so the agent fills this one in (see
 * PATHS_NOTE). Written in capitals like the sources' SOURCE_URL placeholders.
 */
const SKILL_DIR = "SKILL_DIR";

/** Added to the top of every skill whose instructions run a bundled script. */
export const PATHS_NOTE = [
  `> **Paths in this skill.** Run every command from the site's folder. In commands, replace \`${SKILL_DIR}\``,
  "> with the absolute path of the folder that holds this `SKILL.md`. Paths that start with `references/`",
  "> are in that same folder. This also applies to the commands in the files under `references/`.",
].join("\n");

/**
 * Skills an agent must not start by itself, because they publish the site or
 * change its DNS. The plugin says this with `disable-model-invocation`, which
 * the spec lacks; Codex reads it from `agents/openai.yaml` instead. Source names.
 */
export const EXPLICIT_ONLY_SKILLS = ["deploy", "domain"];

const AUTHOR = "David W. Keith";
/** Where the publish tree is built; dist/ is gitignored. */
export const DEFAULT_OUT_DIR = "dist/agent-skills";
/** The repo CI mirrors the build into, and that users install from. */
export const PUBLISH_REPO = "Anglesite/agent-skills";
// skills.sh lowercases owner/repo in its page and badge URLs.
const SKILLS_SH_SLUG = PUBLISH_REPO.toLowerCase();
const SOURCE = "https://github.com/Anglesite/anglesite-skills";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ParsedSkill {
  name: string;
  description: string;
  /** Claude Code's `when_to_use` — folded into the spec description. */
  whenToUse?: string;
  allowedTools?: string;
  argumentHint?: string;
  disableModelInvocation: boolean;
  userInvocable?: boolean;
  body: string;
}

export type SkillClassification = "user-facing" | "model-only" | "both";

export interface BuildResult {
  /** The name in the export, which is also the folder's name. */
  name: string;
  /** Plugin-root-relative paths that were copied into references/. */
  references: string[];
  /** Other skills this skill referenced (rewritten to plain mentions). */
  crossSkillRefs: string[];
  /** Non-fatal problems worth surfacing. */
  warnings: string[];
  /** The emitted SKILL.md contents. */
  skillMd: string;
}

// ---------------------------------------------------------------------------
// parseSkill — read raw single-line frontmatter values verbatim
// ---------------------------------------------------------------------------

export function parseSkill(content: string, version: string): ParsedSkill {
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---\n?/);
  const fm = fmMatch ? fmMatch[1] : "";
  const body = fmMatch ? content.slice(fmMatch[0].length) : content;

  const raw = (key: string): string | undefined => {
    const m = fm.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
    return m ? m[1].trim() : undefined;
  };
  const unquote = (v?: string) =>
    v === undefined ? undefined : v.replace(/^["']|["']$/g, "");

  return {
    name: unquote(raw("name")) ?? "",
    description: unquote(raw("description")) ?? "",
    whenToUse: unquote(raw("when_to_use")),
    // allowed-tools is read raw — it contains commas and parens that would be
    // mangled by naive YAML round-tripping — and normalized at emit time.
    allowedTools: raw("allowed-tools"),
    argumentHint: unquote(raw("argument-hint")),
    disableModelInvocation: /^disable-model-invocation:\s*true\s*$/m.test(fm),
    userInvocable: /^user-invocable:\s*false\s*$/m.test(fm) ? false : undefined,
    body,
  };
}

/**
 * The spec has one `description` that must say what a skill does AND when to
 * use it (agents outside Claude Code see nothing else when deciding to load a
 * skill). Claude Code splits that into `description` + `when_to_use`, so join
 * them here.
 */
export function specDescription(skill: ParsedSkill): string {
  if (!skill.whenToUse) return skill.description;
  const what = /[.!?]$/.test(skill.description) ? skill.description : `${skill.description}.`;
  return `${what} ${skill.whenToUse}`;
}

export function classify(skill: ParsedSkill): SkillClassification {
  if (skill.userInvocable === false) return "model-only";
  if (skill.disableModelInvocation) return "user-facing";
  return "both";
}

// ---------------------------------------------------------------------------
// allowed-tools — normalize to the spec's space-separated string
// ---------------------------------------------------------------------------

/**
 * Split a plugin `allowed-tools` value into individual tool entries. Sources
 * use either a comma list (`Bash(npm run build), Read`) or a YAML/JSON flow
 * array (`["Bash(npm run build)", "Read"]`). Separators inside parentheses
 * belong to the entry, never split it.
 */
export function parseToolList(raw: string): string[] {
  const v = raw.trim();
  if (v.startsWith("[")) {
    try {
      return (JSON.parse(v) as unknown[]).map(String).map((t) => t.trim()).filter(Boolean);
    } catch {
      // Fall through to the tokenizer for non-JSON flow sequences.
    }
  }
  const inner = v.replace(/^\[|\]$/g, "");
  const tools: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of inner) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === "," || /\s/.test(ch))) {
      if (cur.trim()) tools.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) tools.push(cur.trim());
  return tools.map((t) => t.replace(/^["']|["']$/g, ""));
}

/**
 * The spec defines `allowed-tools` as a space-separated string. Entries such
 * as `Bash(npm run build)` keep their inner spaces; parsers split on
 * whitespace outside parentheses, as Claude Code does.
 */
export function formatToolList(tools: string[]): string {
  return tools.join(" ");
}

// ---------------------------------------------------------------------------
// compatibility heuristic — surface real environment requirements
// ---------------------------------------------------------------------------

export function inferCompatibility(skill: ParsedSkill): string {
  const tools = skill.allowedTools ?? "";
  const base =
    "Designed for Claude Code / compatible agents operating inside an Anglesite project (Astro + Keystatic, Node >=22).";
  if (/wrangler|cloudflare/i.test(tools)) {
    return `${base} Deploy/provisioning steps require a Cloudflare account and Wrangler.`;
  }
  return base;
}

// ---------------------------------------------------------------------------
// Reference rewriting
// ---------------------------------------------------------------------------

const PLUGIN_VAR_RE = /\$\{CLAUDE_PLUGIN_ROOT\}/g;
// Matches ${CLAUDE_PLUGIN_ROOT}/<path>, stopping at whitespace or markdown
// delimiters. Trailing sentence punctuation is trimmed afterwards.
const REF_RE = /\$\{CLAUDE_PLUGIN_ROOT\}\/([^\s)`\]"']+)/g;
// A bundled script that a command runs (`node ${ROOT}/x.mjs`, quoted or not) or
// that inline code imports (`from '${ROOT}/x.mjs'`).
const RUN_RE = /\b(node|npx tsx|tsx|bash|zsh|sh)([ \t]+)["']?\$\{CLAUDE_PLUGIN_ROOT\}\/([^\s)`\]"']+)["']?/g;
const IMPORT_RE = /\b(from\s+|import\(\s*)(["'])\$\{CLAUDE_PLUGIN_ROOT\}\//g;

/**
 * Normalize a captured reference into a copyable plugin-root-relative path:
 * drop any `file.ts:symbol()` annotation and trailing sentence punctuation.
 */
function cleanRefPath(p: string): string {
  return p.split(":")[0].replace(/[.,;]+$/, "");
}

/**
 * Rewrite a skill body for the Agent Skills format. Cross-skill references are
 * turned into plain mentions (each skill installs independently); a script that
 * a command runs becomes "SKILL_DIR/references/<path>"; every other
 * ${CLAUDE_PLUGIN_ROOT}/<path> reference is rewritten to references/<path>. Each
 * path is recorded so the file can be bundled.
 */
export function rewriteBody(body: string): {
  body: string;
  references: string[];
  crossSkillRefs: string[];
} {
  const crossSkillRefs = new Set<string>();

  // 0. Backtick-wrapped cross-skill refs: `${ROOT}/skills/x/SKILL.md` -> the `x` skill
  //    (consume the surrounding backticks so we don't nest code spans).
  let out = body.replace(
    /`\$\{CLAUDE_PLUGIN_ROOT\}\/skills\/([a-z0-9-]+)\/SKILL\.md`/g,
    (_m, name: string) => {
      crossSkillRefs.add(name);
      return `the \`${exportName(name)}\` skill`;
    },
  );

  // 1. Cross-skill markdown links: [label](${ROOT}/skills/x/SKILL.md) -> the `x` skill
  out = out.replace(
    /\[[^\]]*\]\(\$\{CLAUDE_PLUGIN_ROOT\}\/skills\/([a-z0-9-]+)\/SKILL\.md\)/g,
    (_m, name: string) => {
      crossSkillRefs.add(name);
      return `the \`${exportName(name)}\` skill`;
    },
  );

  // 2. Bare cross-skill references: ${ROOT}/skills/x/SKILL.md -> the `x` skill
  out = out.replace(
    /\$\{CLAUDE_PLUGIN_ROOT\}\/skills\/([a-z0-9-]+)\/SKILL\.md/g,
    (_m, name: string) => {
      crossSkillRefs.add(name);
      return `the \`${exportName(name)}\` skill`;
    },
  );

  // 3. Collect the file paths to bundle (cleaned of :symbol() annotations),
  //    then rewrite the variable prefix in the prose. The prose keeps the full
  //    path text (incl. any :symbol() annotation); only the prefix changes.
  const references = new Set<string>();
  let m: RegExpExecArray | null;
  REF_RE.lastIndex = 0;
  while ((m = REF_RE.exec(out)) !== null) {
    references.add(cleanRefPath(m[1]));
  }
  //    A command needs more than a relative path: it runs in the site's folder,
  //    so it gets the skill's own folder in front (quoted, as it may have spaces).
  out = out.replace(
    RUN_RE,
    (_m, runner: string, gap: string, path: string) =>
      `${runner}${gap}"${SKILL_DIR}/references/${path}"`,
  );
  out = out.replace(IMPORT_RE, `$1$2${SKILL_DIR}/references/`);
  out = out.replace(/\$\{CLAUDE_PLUGIN_ROOT\}\//g, "references/");
  // Any leftover bare ${CLAUDE_PLUGIN_ROOT} (without a path) -> references root.
  out = out.replace(PLUGIN_VAR_RE, "references");

  return {
    body: out,
    references: [...references].sort(),
    crossSkillRefs: [...crossSkillRefs].sort(),
  };
}

const SOURCE_NAMES = new Set(SKILL_GROUPS.flatMap((g) => g.skills));
// the `a` skill · the a skill · the `a` and `b` skills · the a, b, or c skills
const NAMED_SKILLS_RE =
  /(?<![\w`/.-])(`?)[a-z0-9-]+\1((?:(?:, (?:and |or )?| and | or |\/)`?[a-z0-9-]+`?)*)(?= (?:sub-)?skill(s?)\b)/g;

/**
 * Give the skills that a text names their names in the export: the plugin's
 * `/anglesite:check` command becomes `/anglesite-check-website`, and the `check`
 * skill becomes the `anglesite-check-website` skill. A name without "skill" after it
 * stays, as most are values or fields (`email`, `domain`).
 */
export function renameSkillMentions(text: string): string {
  return text
    .replace(/\/anglesite:([a-z0-9]+(?:-[a-z0-9]+)*)/g, (m, name: string) =>
      SOURCE_NAMES.has(name) ? `/${exportName(name)}` : m,
    )
    .replace(NAMED_SKILLS_RE, (m, tick: string, more: string, plural: string) =>
      // One plain word before "skills" is ordinary text ("photography skills").
      plural && !tick && !more
        ? m
        : m.replace(/[a-z0-9-]+/g, (word) => (SOURCE_NAMES.has(word) ? exportName(word) : word)),
    );
}

// ---------------------------------------------------------------------------
// Frontmatter emission
// ---------------------------------------------------------------------------

export function buildFrontmatter(skill: ParsedSkill, version: string): string {
  const lines: string[] = ["---"];
  lines.push(`name: ${exportName(skill.name)}`);
  // Quote description defensively (it may contain colons).
  lines.push(`description: ${JSON.stringify(renameSkillMentions(specDescription(skill)))}`);
  lines.push("license: ISC");
  lines.push(`compatibility: ${JSON.stringify(inferCompatibility(skill))}`);
  if (skill.allowedTools) {
    lines.push(`allowed-tools: ${JSON.stringify(formatToolList(parseToolList(skill.allowedTools)))}`);
  }
  lines.push("metadata:");
  lines.push(`  author: ${JSON.stringify(AUTHOR)}`);
  lines.push(`  version: ${JSON.stringify(version)}`);
  lines.push(`  source: ${JSON.stringify(SOURCE)}`);
  // Preserve the plugin's invocation intent as metadata (no spec equivalent).
  lines.push(`  invocation: ${JSON.stringify(classify(skill))}`);
  if (skill.argumentHint) {
    lines.push(`  argument-hint: ${JSON.stringify(skill.argumentHint)}`);
  }
  lines.push("---");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Validation (mirrors the agentskills.io spec rules)
// ---------------------------------------------------------------------------

export function validateSkillName(name: string): string[] {
  const errors: string[] = [];
  if (name.length < 1 || name.length > 64)
    errors.push(`name must be 1-64 chars (got ${name.length})`);
  if (!/^[a-z0-9-]+$/.test(name))
    errors.push(`name "${name}" must be lowercase alphanumerics and hyphens only`);
  if (name.startsWith("-") || name.endsWith("-"))
    errors.push(`name "${name}" must not start or end with a hyphen`);
  if (name.includes("--"))
    errors.push(`name "${name}" must not contain consecutive hyphens`);
  return errors;
}

export function validateSkill(skill: ParsedSkill): string[] {
  const errors = skill.name ? validateSkillName(exportName(skill.name)) : ["name is missing"];
  const description = renameSkillMentions(specDescription(skill));
  if (description.length < 1 || description.length > 1024)
    errors.push(`description must be 1-1024 chars (got ${description.length})`);
  if (!skill.whenToUse)
    errors.push("missing when_to_use — the spec description must say when to use the skill");
  return errors;
}

// ---------------------------------------------------------------------------
// buildSkill — produce the in-memory result for one skill
// ---------------------------------------------------------------------------

export function buildSkill(content: string, version: string): BuildResult {
  const skill = parseSkill(content, version);
  const warnings: string[] = [];

  for (const e of validateSkill(skill)) warnings.push(`INVALID: ${e}`);

  const { body, references, crossSkillRefs } = rewriteBody(skill.body);
  const frontmatter = buildFrontmatter(skill, version);
  const skillMd = `${frontmatter}\n${renameSkillMentions(body)}`;

  const lineCount = skillMd.split("\n").length;
  if (lineCount > 500) {
    warnings.push(
      `SKILL.md is ${lineCount} lines (>500 recommended) — consider splitting into references/`,
    );
  }

  return { name: exportName(skill.name), references, crossSkillRefs, warnings, skillMd };
}

// ---------------------------------------------------------------------------
// Relative-import walking — bundled scripts must be runnable, so every copied
// script file drags its relative-import closure into references/ with it.
// ---------------------------------------------------------------------------

const SCRIPT_FILE_RE = /\.(mjs|cjs|js|ts|mts)$/;

// import/export ... from './x' · side-effect import './x' · dynamic import('./x')
const RELATIVE_IMPORT_RES = [
  /(?:import|export)\s[^'"()]*?from\s*['"](\.[^'"]+)['"]/g,
  /import\s*['"](\.[^'"]+)['"]/g,
  /import\(\s*['"](\.[^'"]+)['"]\s*\)/g,
];

/** Static relative import specifiers ('./x.mjs', '../y/z.mjs') in a script. */
export function relativeImports(source: string): string[] {
  const specs = new Set<string>();
  for (const re of RELATIVE_IMPORT_RES) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) specs.add(m[1]);
  }
  return [...specs].sort();
}

// Shell scripts locate plugin files through a PLUGIN_ROOT variable derived
// from their own path ($PLUGIN_ROOT/template, ${PLUGIN_ROOT}/package.json).
const SHELL_ROOT_REF_RE = /\$\{?PLUGIN_ROOT\}?\/([A-Za-z0-9_.\/-]+)/g;

/** Plugin-root-relative paths a shell script reads via $PLUGIN_ROOT. */
export function shellRootRefs(source: string): string[] {
  const refs = new Set<string>();
  SHELL_ROOT_REF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SHELL_ROOT_REF_RE.exec(source)) !== null) {
    refs.add(m[1].replace(/\/+$/, ""));
  }
  return [...refs].sort();
}

/**
 * Resolve an import target the way Node/Vite would for this repo's sources:
 * exact path, the TS ESM convention ('./x.js' compiled from './x.ts'), then
 * extensionless specifiers ('./x' → x.ts / x.mjs / x.js / x/index.*).
 * Returns the input unchanged when nothing matches.
 */
function resolveImport(target: string): string {
  if (existsSync(target) && statSync(target).isFile()) return target;
  const candidates = [
    ...(target.endsWith(".js") ? [target.replace(/\.js$/, ".ts")] : []),
    ...[".ts", ".mts", ".mjs", ".js"].map((ext) => target + ext),
    ...["index.ts", "index.mjs", "index.js"].map((f) => join(target, f)),
  ];
  return candidates.find((c) => existsSync(c)) ?? target;
}

/** All files under a path (the file itself, or a directory walk). */
function filesUnder(path: string): string[] {
  if (statSync(path).isFile()) return [path];
  return readdirSync(path, { withFileTypes: true }).flatMap((e) => filesUnder(join(path, e.name)));
}

/** All script files under a path. */
function scriptFilesUnder(path: string): string[] {
  return filesUnder(path).filter((f) => SCRIPT_FILE_RE.test(f));
}

// ---------------------------------------------------------------------------
// emitSkill — write the result + bundled references to disk
// ---------------------------------------------------------------------------

// Copied into the site as is, so its plugin variable is for the plugin's own MCP
// server, which a standalone install doesn't have (docs/dev/agent-skills.md).
const KEEPS_PLUGIN_VAR = new Set(["references/template/.mcp.json"]);

/** Put the paths note right after the frontmatter. */
function withPathsNote(skillMd: string): string {
  return skillMd.replace(
    /^(---\n[\s\S]*?\n---\n)\n*/,
    (_m, fm: string) => `${fm}\n${PATHS_NOTE}\n\n`,
  );
}

// Top-level directories too large to bundle wholesale for a dynamic reference.
const NO_BULK_BUNDLE = new Set(["template"]);

/** A path segment is a placeholder if it's bracketed (<x>) or ALL_CAPS. */
function isPlaceholderSegment(seg: string): boolean {
  if (seg.includes("<") || seg.includes(">")) return true;
  const base = seg.replace(/\.[a-z0-9]+$/i, "");
  return /^[A-Z][A-Z0-9_]{2,}$/.test(base);
}

/** Static directory prefix before the first placeholder segment. */
function staticPrefix(path: string): string {
  const segs = path.split("/");
  const out: string[] = [];
  for (const seg of segs) {
    if (isPlaceholderSegment(seg)) break;
    out.push(seg);
  }
  // Drop a trailing non-placeholder filename so we keep only the directory.
  if (out.length === segs.length && /\.[a-z0-9]+$/i.test(out[out.length - 1])) {
    out.pop();
  }
  return out.join("/");
}

export function emitSkill(
  result: BuildResult,
  pluginRoot: string,
  outRoot: string,
): string[] {
  const warnings = [...result.warnings];
  const skillDir = join(outRoot, result.name);
  if (existsSync(skillDir)) rmSync(skillDir, { recursive: true, force: true });
  mkdirSync(skillDir, { recursive: true });

  let runsBundledScript = result.skillMd.includes(`${SKILL_DIR}/`);

  const bundled = new Set<string>();

  const dynamicRefs: string[] = [];

  /**
   * Resolve a ${CLAUDE_PLUGIN_ROOT}-relative reference (found either in the
   * top-level SKILL.md or inside a nested bundled doc) and bundle it.
   */
  function bundleRef(ref: string) {
    if (existsSync(join(pluginRoot, ref))) {
      copyInto(ref);
      return;
    }
    // Path doesn't exist verbatim. If it's a runtime-computed (placeholder)
    // path, bundle its static parent directory so the path resolves at runtime.
    // Deferred until everything else is bundled: a script may already have
    // pulled in that parent (update.sh bundles template/ for template/<path>).
    if (ref.split("/").some(isPlaceholderSegment)) {
      dynamicRefs.push(ref);
      return;
    }
    warnings.push(`MISSING REFERENCE: ${ref} (referenced but not found in plugin root)`);
  }

  function bundleDynamicRef(ref: string) {
    const prefix = staticPrefix(ref);
    if (prefix && isBundled(prefix)) return;
    if (prefix && !NO_BULK_BUNDLE.has(prefix) && existsSync(join(pluginRoot, prefix))) {
      copyInto(prefix);
    } else {
      warnings.push(
        `DYNAMIC REF: ${ref} left as references/${ref} (resolved at runtime; parent not bundled)`,
      );
    }
  }

  /** Whether relPath, or a directory containing it, is already bundled. */
  function isBundled(relPath: string): boolean {
    return [...bundled].some((b) => relPath === b || relPath.startsWith(`${b}/`));
  }

  function copyInto(relPath: string) {
    if (isBundled(relPath)) return;
    const src = join(pluginRoot, relPath);
    const dest = join(skillDir, "references", relPath);
    mkdirSync(dirname(dest), { recursive: true });
    const st = statSync(src);
    cpSync(src, dest, { recursive: st.isDirectory() });
    bundled.add(relPath);
    // Markdown reference files can themselves contain ${CLAUDE_PLUGIN_ROOT}
    // links (e.g. a skill's companion doc pointing at another plugin doc).
    // Rewrite those the same way the top-level SKILL.md body is rewritten,
    // and bundle whatever they point to, so the chain resolves standalone
    // instead of shipping a dangling variable reference. This covers the files of
    // a directory bundled whole (docs/import/) too.
    for (const mdFile of filesUnder(src).filter((f) => f.endsWith(".md"))) {
      const content = readFileSync(mdFile, "utf-8");
      const mdRel = relative(pluginRoot, mdFile);
      const { body, references: nestedRefs } = rewriteBody(content);
      // The site's own files stay the same in both channels, because the update
      // skill compares a site with the template, whichever channel made the site.
      const inTemplate = mdRel.split(sep)[0] === "template";
      const rewritten = inTemplate ? body : renameSkillMentions(body);
      if (rewritten === content) continue;
      writeFileSync(join(skillDir, "references", mdRel), rewritten);
      runsBundledScript ||= rewritten.includes(`${SKILL_DIR}/`);
      for (const nestedRef of nestedRefs) bundleRef(nestedRef);
    }
    // Shell scripts read plugin files through $PLUGIN_ROOT at runtime (e.g.
    // scaffold.sh copies $PLUGIN_ROOT/template); bundle those explicitly, even
    // directories NO_BULK_BUNDLE keeps out of placeholder resolution.
    if (st.isFile() && relPath.endsWith(".sh")) {
      for (const shellRef of shellRootRefs(readFileSync(src, "utf-8"))) {
        if (existsSync(join(pluginRoot, shellRef))) copyInto(shellRef);
        else warnings.push(`MISSING REFERENCE: ${relPath} reads $PLUGIN_ROOT/${shellRef} (not found)`);
      }
    }
    // Follow relative imports so bundled scripts stay runnable: references/
    // preserves the plugin-root-relative layout, so each import target lands
    // exactly where the importing file expects it.
    for (const scriptFile of scriptFilesUnder(src)) {
      const scriptRel = relative(pluginRoot, scriptFile);
      for (const spec of relativeImports(readFileSync(scriptFile, "utf-8"))) {
        const target = resolveImport(resolve(dirname(scriptFile), spec));
        const targetRel = relative(pluginRoot, target);
        if (targetRel.startsWith("..") || !existsSync(target)) {
          warnings.push(`MISSING IMPORT: ${scriptRel} imports ${spec} (${targetRel} not found)`);
          continue;
        }
        copyInto(targetRel);
      }
    }
  }

  for (const ref of result.references) {
    bundleRef(ref);
  }
  for (const ref of dynamicRefs) {
    bundleDynamicRef(ref);
  }

  const skillMd = runsBundledScript ? withPathsNote(result.skillMd) : result.skillMd;
  writeFileSync(join(skillDir, "SKILL.md"), skillMd.endsWith("\n") ? skillMd : skillMd + "\n");

  if (EXPLICIT_ONLY_SKILLS.some((n) => exportName(n) === result.name)) {
    mkdirSync(join(skillDir, "agents"), { recursive: true });
    writeFileSync(join(skillDir, "agents", "openai.yaml"), OPENAI_EXPLICIT_ONLY);
  }

  // Only the plugin sets this variable, so an agent can't resolve one left behind.
  for (const file of filesUnder(skillDir)) {
    const rel = relative(skillDir, file).split(sep).join("/");
    if (!KEEPS_PLUGIN_VAR.has(rel) && readFileSync(file, "utf-8").includes(PLUGIN_VAR)) {
      warnings.push(`LEFTOVER VARIABLE: ${rel} still contains ${PLUGIN_VAR}`);
    }
  }

  return warnings;
}

// ---------------------------------------------------------------------------
// Files for other agents
// ---------------------------------------------------------------------------

/** Codex's per-skill settings: https://learn.chatgpt.com/docs/build-skills */
const OPENAI_EXPLICIT_ONLY = `# Generated. Codex runs this skill only when the person names it ($skill-name).
policy:
  allow_implicit_invocation: false
`;

export interface PackageInfo {
  name: string;
  version: string;
  description: string;
  license: string;
  homepage: string;
  keywords: string[];
}

/**
 * The manifest that makes the publish repo an Agent Plugin
 * (https://agent-plugins.org/specification): with it, agents that support the
 * standard install the whole skills/ folder as one plugin. It targets 1.0.0
 * because a client must reject a version it doesn't know, and the export uses
 * nothing that 1.1.0 adds.
 */
export function renderPluginManifest(pkg: PackageInfo): string {
  const manifest = {
    $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    author: { name: AUTHOR },
    homepage: pkg.homepage,
    repository: SOURCE,
    license: pkg.license,
    keywords: pkg.keywords,
  };
  return JSON.stringify(manifest, null, 2) + "\n";
}

// ---------------------------------------------------------------------------
// buildAll — the whole publish tree (what Anglesite/agent-skills holds)
// ---------------------------------------------------------------------------

export interface BuildAllOptions {
  /** Plugin root (holds skills/, docs/, template/, package.json). */
  root: string;
  /** Output root. Skills land in <outRoot>/skills/anglesite-<name>/. */
  outRoot: string;
  /** Build only these skills (source names); the index and LICENSE are left alone. */
  only?: string[];
  log?: (line: string) => void;
}

export function buildAll({ root, outRoot, only = [], log = () => {} }: BuildAllOptions): {
  names: string[];
  warnings: number;
} {
  // Only skills/ is exported — deliberately NOT .claude/skills/, which holds
  // Claude-Code-native skills for developing this plugin (never shipped to end
  // users). Widening this glob would publish internal tooling to skills.sh.
  const skillsDir = join(root, "skills");
  const skillsOut = join(outRoot, "skills");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")) as PackageInfo;
  const { version } = pkg;

  const names = readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(skillsDir, e.name, "SKILL.md")))
    .map((e) => e.name)
    .filter((n) => only.length === 0 || only.includes(n))
    .sort();

  if (only.length > 0 && names.length === 0) {
    throw new Error(`No matching skills for: ${only.join(", ")}`);
  }

  // A full build starts clean so a removed or renamed skill disappears.
  if (only.length === 0) rmSync(skillsOut, { recursive: true, force: true });
  mkdirSync(skillsOut, { recursive: true });

  let totalWarnings = 0;
  const built: { name: string; description: string; invocation: SkillClassification }[] = [];
  for (const name of names) {
    const content = readFileSync(join(skillsDir, name, "SKILL.md"), "utf-8");
    const parsed = parseSkill(content, version);
    const result = buildSkill(content, version);
    const warnings = emitSkill(result, root, skillsOut);
    built.push({
      name: result.name,
      description: renameSkillMentions(specDescription(parsed)),
      invocation: classify(parsed),
    });
    log(
      `✓ ${name} → ${result.name} — ${result.references.length} reference(s), ${result.crossSkillRefs.length} cross-skill mention(s)${
        warnings.length ? `, ${warnings.length} warning(s)` : ""
      }`,
    );
    for (const w of warnings) {
      log(`    ⚠ ${w}`);
      totalWarnings++;
    }
  }

  // Regenerate the index only on a full build, so partial builds don't truncate it.
  if (only.length === 0) {
    writeFileSync(join(outRoot, "README.md"), renderIndex(built, version) + "\n");
    cpSync(join(root, "LICENSE"), join(outRoot, "LICENSE"));
    // skills.sh repo-page sections; every skill must sit in exactly one group.
    writeFileSync(join(outRoot, "skills.sh.json"), renderSkillsShConfig(SKILL_GROUPS));
    writeFileSync(join(outRoot, "plugin.json"), renderPluginManifest(pkg));
    const unknown = (list: string[]) => list.filter((n) => !names.includes(n));
    const exported = built.map((b) => b.name);
    const twice = exported.filter((n, i) => exported.indexOf(n) !== i);
    for (const w of [
      ...checkGroups(SKILL_GROUPS, names),
      ...unknown(EXPLICIT_ONLY_SKILLS).map((n) => `EXPLICIT_ONLY_SKILLS names an unknown skill ${n}`),
      ...unknown(Object.keys(FULLER_NAMES)).map((n) => `FULLER_NAMES names an unknown skill ${n}`),
      ...twice.map((n) => `two skills have the exported name ${n}`),
    ]) {
      log(`⚠ ${w}`);
      totalWarnings++;
    }
  }

  return { names, warnings: totalWarnings };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const isMain =
  process.argv[1]?.endsWith("build-agent-skills.ts") ||
  process.argv[1]?.endsWith("build-agent-skills.js");

if (isMain) {
  const root = resolve(import.meta.dirname ?? ".", "..");
  const args = process.argv.slice(2);
  const strict = args.includes("--strict");
  const outIdx = args.indexOf("--out");
  const outRoot = outIdx >= 0 ? resolve(args[outIdx + 1]) : join(root, DEFAULT_OUT_DIR);
  // Positional args (not flags, not the --out value) name a subset of skills.
  const only = args.filter((a, i) => !a.startsWith("--") && !(outIdx >= 0 && i === outIdx + 1));

  try {
    const { names, warnings } = buildAll({ root, outRoot, only, log: (l) => console.log(l) });
    console.log(
      `\nBuilt ${names.length} skill(s) into ${relative(root, outRoot) || "."}/${
        warnings ? ` (${warnings} warning(s))` : ""
      }`,
    );
    if (strict && warnings > 0) process.exit(1);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// renderIndex — the publish repo README.md (generated)
// ---------------------------------------------------------------------------

export function renderIndex(
  skills: { name: string; description: string; invocation: SkillClassification }[],
  version: string,
): string {
  const sorted = [...skills].sort((a, b) => a.name.localeCompare(b.name));
  const lines: string[] = [
    "<!-- Auto-generated by bin/build-agent-skills.ts in Anglesite/anglesite-skills — do not edit here. -->",
    "",
    "# Anglesite — Open Agent Skills",
    "",
    `[![skills.sh](https://skills.sh/b/${SKILLS_SH_SLUG})](https://skills.sh/${SKILLS_SH_SLUG})`,
    "",
    "[Anglesite](https://github.com/Anglesite/anglesite-skills) is an AI webmaster that builds,",
    "designs, and deploys small-business websites (Astro + Keystatic on Cloudflare Workers).",
    `These are its skills in the [Agent Skills](https://agentskills.io) format, for any agent the`,
    "[skills CLI](https://www.skills.sh) supports. Each skill is self-contained: bundled reference",
    "material lives in its `references/` directory.",
    "",
    "> **Generated — do not edit or open pull requests here.** This repo is rebuilt from",
    "> [`Anglesite/anglesite-skills`](https://github.com/Anglesite/anglesite-skills) on every",
    "> merge to `main`. File issues and changes there.",
    "",
    `**Version:** ${version} · **License:** ISC · ${sorted.length} skills`,
    "",
    "## Install",
    "",
    "```sh",
    "# pick from the full collection",
    `npx skills add ${PUBLISH_REPO}`,
    "# one skill",
    `npx skills add ${PUBLISH_REPO} --skill ${exportName("start")}`,
    "```",
    "",
    `Start with \`${exportName("start")}\` in an empty folder: it scaffolds the site the other skills work on.`,
    "",
    "The first copies of these skills had short names, such as `start` and `deploy`. An update does not",
    "rename them. Remove them with `npx skills remove`, then install again.",
    "",
    "This repository is also one [Agent Plugin](https://agent-plugins.org), with all the skills in it, for",
    "agents that [support the standard](https://agent-plugins.org/compatible-clients).",
    "",
    `In Codex, ${EXPLICIT_ONLY_SKILLS.map((n) => `\`$${exportName(n)}\``).join(" and ")} run only when you name them, because they publish the site or change its DNS.`,
    "",
    "## Skills",
    "",
    "| Skill | Description |",
    "|---|---|",
  ];
  for (const s of sorted) {
    lines.push(`| [\`${s.name}\`](skills/${s.name}/SKILL.md) | ${s.description} |`);
  }
  lines.push("");
  return lines.join("\n");
}
