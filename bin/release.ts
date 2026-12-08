/**
 * Bump version across all manifests on a release/v<version> branch cut from
 * origin/main, push it, and open a pull request. Merging that PR publishes the
 * release: .github/workflows/release.yml sees the version change on main, tags
 * the merge commit, builds the plugin zip, and creates the GitHub release.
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

  // Start from a clean tree on the latest main so the bump PR merges cleanly.
  if (run("git status --porcelain")) {
    console.error("Working tree has uncommitted changes — commit or stash them first.");
    process.exit(1);
  }
  run("git fetch origin main");
  const startRef = run("git rev-parse --abbrev-ref HEAD");
  const startSha = run("git rev-parse HEAD");

  // Determine current version from the source of truth (as of origin/main)
  const current = JSON.parse(run("git show origin/main:package.json")).version as string;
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

  const tag = `v${next}`;
  const branch = `release/${tag}`;
  run(`git switch -c ${branch} origin/main`);
  console.log(`Bumping to: ${next} on ${branch}\n`);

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

  // Commit and push the release branch. No tag here: CI tags the merge commit.
  run(`git add ${[...MANIFEST_FILES, ...lockfiles].join(" ")} .claude/CLAUDE.md`);
  run(`git commit -m "chore: release ${tag}"`);
  run(`git push -u origin ${branch}`);
  console.log(`\nCommitted and pushed ${branch}`);

  // Open the PR. Merging it publishes the release.
  try {
    const url = run(
      `gh pr create --base main --head ${branch} --title "chore: release ${tag}" ` +
        `--body "Bumps all manifests to ${next}. Merging this PR tags the merge commit ${tag} ` +
        `and publishes the GitHub release (.github/workflows/release.yml)."`,
    );
    console.log(`Opened ${url} — merge it to publish ${tag}`);
  } catch {
    console.log(
      `Could not open the PR with gh — open one from ${branch} into main; merging it publishes ${tag}.`,
    );
  }

  // Return to where we started and drop the local release branch: it lives on
  // origin until the PR merges, so nothing is lost. -D, not -d, because the
  // branch isn't merged into the starting branch yet.
  run(startRef === "HEAD" ? `git switch --detach ${startSha}` : `git switch ${startRef}`);
  run(`git branch -D ${branch}`);
  console.log(`Removed local branch ${branch} (it stays on origin until the PR merges)`);
}
