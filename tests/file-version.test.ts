import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileVersion, readFileVersion } from "../server/file-version.mjs";

describe("fileVersion", () => {
  it("is deterministic for identical content", () => {
    expect(fileVersion("a")).toBe(fileVersion("a"));
  });

  it("changes when content changes", () => {
    expect(fileVersion("a")).not.toBe(fileVersion("b"));
  });

  it("matches the sha256:<12 hex> format", () => {
    expect(fileVersion("hello")).toMatch(/^sha256:[0-9a-f]{12}$/);
  });
});

describe("readFileVersion", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anglesite-file-version-"));
    mkdirSync(join(dir, "src", "styles"), { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns the same hash apply_edit checks baseVersion against", () => {
    const css = ":root {\n  --color-primary: #2563eb;\n}\n";
    writeFileSync(join(dir, "src", "styles", "global.css"), css);
    expect(readFileVersion(dir, "src/styles/global.css")).toEqual({
      path: "src/styles/global.css",
      version: fileVersion(css),
    });
  });

  it.each([
    ["absolute path", "/etc/passwd"],
    ["parent traversal", "../outside.css"],
    ["nested traversal", "src/../../outside.css"],
    ["empty path", ""],
  ])("refuses %s as invalid-input", (_label, relPath) => {
    expect(() => readFileVersion(dir, relPath)).toThrow(
      expect.objectContaining({ name: "FileVersionError", reason: "invalid-input" }),
    );
  });

  it("refuses a symlink that escapes the project root", () => {
    const outside = mkdtempSync(join(tmpdir(), "anglesite-outside-"));
    try {
      writeFileSync(join(outside, "secret.css"), "x");
      symlinkSync(join(outside, "secret.css"), join(dir, "src", "styles", "link.css"));
      expect(() => readFileVersion(dir, "src/styles/link.css")).toThrow(
        expect.objectContaining({ reason: "invalid-input" }),
      );
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("reports a missing file as read-failed", () => {
    expect(() => readFileVersion(dir, "src/styles/global.css")).toThrow(
      expect.objectContaining({ reason: "read-failed" }),
    );
  });

  it("reports a directory as read-failed", () => {
    expect(() => readFileVersion(dir, "src/styles")).toThrow(
      expect.objectContaining({ reason: "read-failed" }),
    );
  });
});
