/**
 * Bump version across all manifests, commit, tag, and push.
 * The tag push triggers .github/workflows/release.yml, which builds
 * the plugin zip and creates the GitHub release.
 *
 * Usage:
 *   pnpm tsx bin/release.ts 0.16.0
 *   pnpm tsx bin/release.ts patch    # 0.15.0 → 0.15.1
 *   pnpm tsx bin/release.ts minor    # 0.15.0 → 0.16.0
 *   pnpm tsx bin/release.ts major    # 0.15.0 → 1.0.0
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import semver from "semver";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const MANIFEST_FILES = [
  "package.json",
  ".claude-plugin/plugin.json",
  "template/package.json",
];

/**
 * npm lockfiles record their package's own version (top-level `version` and
 * `packages[""].version`). Each must be bumped with its manifest, or the next
 * `npm install` rewrites it and leaves the working tree dirty.
 *
 * These are optional: a `pnpm-lock.yaml` does not record the package's own
 * version, so a pnpm-managed package has nothing to bump here.
 */
const NPM_LOCKFILES = ["package-lock.json", "template/package-lock.json"];

// ---------------------------------------------------------------------------
// Helpers (exported for testing)
// ---------------------------------------------------------------------------

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, rel), "utf-8"));
}

function writeJson(rel: string, data: Record<string, unknown>): void {
  writeFileSync(join(root, rel), JSON.stringify(data, null, 2) + "\n");
}

function run(cmd: string): string {
  return execSync(cmd, { cwd: root, encoding: "utf-8", stdio: "pipe" }).trim();
}

export function bump(current: string, type: "patch" | "minor" | "major"): string {
  const next = semver.inc(current, type);
  if (!next) throw new Error(`Cannot bump "${current}" by "${type}"`);
  return next;
}

export function isValidSemver(v: string): boolean {
  return semver.valid(v) !== null;
}

/**
 * Replace the **Version:** line in a CLAUDE.md file with the given version.
 */
export function updateClaudeMdVersion(filePath: string, version: string): void {
  const content = readFileSync(filePath, "utf-8");
  const pattern = /(\*\*Version:\*\*\s+)[\d.][-\w.]*/;
  if (!pattern.test(content)) {
    throw new Error(`No **Version:** line found in ${filePath}`);
  }
  writeFileSync(filePath, content.replace(pattern, `$1${version}`));
}

/**
 * Set a package-lock.json's own version — the top-level `version` and the
 * root package entry `packages[""].version` — without touching any dependency.
 * Editing the JSON directly keeps a release offline and deterministic;
 * `npm install --package-lock-only` would also re-resolve the tree.
 */
export function updateLockfileVersion(filePath: string, version: string): void {
  const lock = JSON.parse(readFileSync(filePath, "utf-8"));
  const rootPackage = lock.packages?.[""];
  if (typeof lock.version !== "string" || !rootPackage) {
    throw new Error(`Not a package-lock.json with a root package entry: ${filePath}`);
  }
  lock.version = version;
  rootPackage.version = version;
  writeFileSync(filePath, JSON.stringify(lock, null, 2) + "\n");
}

/** The npm lockfiles that exist under `projectRoot`, as root-relative paths. */
export function findNpmLockfiles(projectRoot: string): string[] {
  return NPM_LOCKFILES.filter((file) => existsSync(join(projectRoot, file)));
}

// ---------------------------------------------------------------------------
// Main — only runs when executed directly
// ---------------------------------------------------------------------------

const isDirectRun =
  process.argv[1] &&
  fileURLToPath(import.meta.url).endsWith(process.argv[1].replace(/\.js$/, ".ts"));

if (isDirectRun) {
  const arg = process.argv[2];
  if (!arg) {
    console.error("Usage: pnpm tsx bin/release.ts <version | patch | minor | major>");
    process.exit(1);
  }

  // Determine current version from the source of truth
  const current = readJson("package.json").version as string;
  console.log(`Current version: ${current}`);

  // Resolve target version
  let next: string;
  if (["patch", "minor", "major"].includes(arg)) {
    next = bump(current, arg as "patch" | "minor" | "major");
  } else if (isValidSemver(arg)) {
    next = arg;
  } else {
    console.error(`Invalid argument: "${arg}". Use a semver (1.2.3) or patch/minor/major.`);
    process.exit(1);
  }

  if (next === current) {
    console.error(`Version is already ${current}.`);
    process.exit(1);
  }

  console.log(`Bumping to: ${next}\n`);

  // Update all manifests
  for (const file of MANIFEST_FILES) {
    const data = readJson(file);
    const old = data.version as string;
    data.version = next;
    writeJson(file, data);
    console.log(`  ${file}: ${old} → ${next}`);
  }

  // Update each npm lockfile's own version to match its manifest
  const lockfiles = findNpmLockfiles(root);
  for (const file of lockfiles) {
    updateLockfileVersion(join(root, file), next);
    console.log(`  ${file}: → ${next}`);
  }

  // Update .claude/CLAUDE.md
  const claudeMdPath = join(root, ".claude", "CLAUDE.md");
  updateClaudeMdVersion(claudeMdPath, next);
  console.log(`  .claude/CLAUDE.md: → ${next}`);

  // Commit and tag
  const tag = `v${next}`;
  run(`git add ${[...MANIFEST_FILES, ...lockfiles].join(" ")} .claude/CLAUDE.md`);
  run(`git commit -m "chore: release ${tag}"`);
  // Annotated tag with a message: a lightweight `git tag <name>` fails with
  // "no tag message?" when the releaser has tag.gpgSign enabled.
  run(`git tag -a -m "chore: release ${tag}" ${tag}`);
  console.log(`\nCommitted and tagged ${tag}`);

  // Push commit + tag — CI creates the release.
  // Push only the new tag (not `--tags`) so stale local tags can't fail the push.
  run("git push");
  run(`git push origin ${tag}`);
  console.log("Pushed to origin — CI will create the release");
}
