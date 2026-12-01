import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  bump,
  isValidSemver,
  findNpmLockfiles,
  updateClaudeMdVersion,
  updateLockfileVersion,
} from "../bin/release.js";

// ---------------------------------------------------------------------------
// bump
// ---------------------------------------------------------------------------

describe("bump", () => {
  it("bumps patch", () => {
    expect(bump("0.16.1", "patch")).toBe("0.16.2");
  });

  it("bumps minor", () => {
    expect(bump("0.16.1", "minor")).toBe("0.17.0");
  });

  it("bumps major", () => {
    expect(bump("0.16.1", "major")).toBe("1.0.0");
  });
});

// ---------------------------------------------------------------------------
// isValidSemver
// ---------------------------------------------------------------------------

describe("isValidSemver", () => {
  it("accepts valid semver", () => {
    expect(isValidSemver("1.2.3")).toBe(true);
  });

  it("rejects partial version", () => {
    expect(isValidSemver("1.2")).toBe(false);
  });

  it("accepts prerelease suffix", () => {
    expect(isValidSemver("1.0.0-beta.1")).toBe(true);
  });

  it("rejects text", () => {
    expect(isValidSemver("patch")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// updateClaudeMdVersion
// ---------------------------------------------------------------------------

describe("updateClaudeMdVersion", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "anglesite-release-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("updates the version string in CLAUDE.md", () => {
    const claudeMd = join(tmpDir, "CLAUDE.md");
    writeFileSync(
      claudeMd,
      "# Anglesite\n\n**Version:** 0.16.1 · **License:** ISC · **Node:** >=22\n\nMore content.\n"
    );
    updateClaudeMdVersion(claudeMd, "0.16.4");
    const result = readFileSync(claudeMd, "utf-8");
    expect(result).toContain("**Version:** 0.16.4");
    expect(result).not.toContain("0.16.1");
  });

  it("preserves surrounding content", () => {
    const claudeMd = join(tmpDir, "CLAUDE.md");
    const content =
      "# Anglesite\n\n**Version:** 1.0.0 · **License:** ISC · **Node:** >=22 · **Module system:** ESM\n\n## Structure\n";
    writeFileSync(claudeMd, content);
    updateClaudeMdVersion(claudeMd, "1.1.0");
    const result = readFileSync(claudeMd, "utf-8");
    expect(result).toContain("# Anglesite");
    expect(result).toContain("## Structure");
    expect(result).toContain("**Version:** 1.1.0");
  });

  it("throws if no version line is found", () => {
    const claudeMd = join(tmpDir, "CLAUDE.md");
    writeFileSync(claudeMd, "# Anglesite\n\nNo version line here.\n");
    expect(() => updateClaudeMdVersion(claudeMd, "1.0.0")).toThrow(
      /Version.*line/i
    );
  });

  it("keeps .claude/CLAUDE.md in sync with manifests (real project)", () => {
    // Validates the actual project state — this is the regression test
    const root = join(import.meta.dirname, "..");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
    const claudeMd = readFileSync(join(root, ".claude", "CLAUDE.md"), "utf-8");
    const match = claudeMd.match(/\*\*Version:\*\*\s+([\d.][-\w.]*)/);
    expect(match, ".claude/CLAUDE.md should contain a **Version:** line").not.toBeNull();
    expect(match![1]).toBe(pkg.version);
  });
});

// ---------------------------------------------------------------------------
// updateLockfileVersion
// ---------------------------------------------------------------------------

describe("updateLockfileVersion", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "anglesite-release-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const lockfile = () => ({
    name: "anglesite",
    version: "1.11.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "anglesite", version: "1.11.0", dependencies: { semver: "^7.0.0" } },
      "node_modules/semver": { version: "7.6.0", resolved: "https://example.test/semver.tgz" },
    },
  });

  it("bumps the top-level version and the root package entry", () => {
    const path = join(tmpDir, "package-lock.json");
    writeFileSync(path, JSON.stringify(lockfile(), null, 2) + "\n");
    updateLockfileVersion(path, "1.12.0");
    const result = JSON.parse(readFileSync(path, "utf-8"));
    expect(result.version).toBe("1.12.0");
    expect(result.packages[""].version).toBe("1.12.0");
  });

  it("changes nothing else — dependencies, key order, and formatting survive", () => {
    const path = join(tmpDir, "package-lock.json");
    const before = JSON.stringify(lockfile(), null, 2) + "\n";
    writeFileSync(path, before);
    updateLockfileVersion(path, "1.12.0");
    expect(readFileSync(path, "utf-8")).toBe(before.replaceAll('"1.11.0"', '"1.12.0"'));
  });

  it("throws on a file that is not a lockfile with a root package entry", () => {
    const path = join(tmpDir, "package-lock.json");
    writeFileSync(path, JSON.stringify({ name: "x", version: "1.0.0" }));
    expect(() => updateLockfileVersion(path, "1.0.1")).toThrow(/root package entry/);
  });

  it("finds only the npm lockfiles that exist", () => {
    expect(findNpmLockfiles(tmpDir)).toEqual([]);
    mkdirSync(join(tmpDir, "template"));
    writeFileSync(join(tmpDir, "template", "package-lock.json"), "{}");
    writeFileSync(join(tmpDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    expect(findNpmLockfiles(tmpDir)).toEqual(["template/package-lock.json"]);
    writeFileSync(join(tmpDir, "package-lock.json"), "{}");
    expect(findNpmLockfiles(tmpDir)).toEqual(["package-lock.json", "template/package-lock.json"]);
  });

  const root = join(import.meta.dirname, "..");

  // Skipped for a package with no npm lockfile (e.g. pnpm-managed): a
  // pnpm-lock.yaml does not record the package's own version.
  it.each(["package-lock.json", "template/package-lock.json"])(
    "keeps %s in sync with its package.json (real project)",
    (lockPath) => {
      if (!existsSync(join(root, lockPath))) return;
      // Regression test: a release that bumps package.json but not its
      // lockfile leaves every later `npm install` with a dirty working tree.
      const pkg = JSON.parse(
        readFileSync(join(root, lockPath.replace("package-lock.json", "package.json")), "utf-8"),
      );
      const lock = JSON.parse(readFileSync(join(root, lockPath), "utf-8"));
      expect(lock.version).toBe(pkg.version);
      expect(lock.packages[""].version).toBe(pkg.version);
    },
  );
});
