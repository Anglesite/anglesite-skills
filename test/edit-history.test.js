import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { OUTSIDE_CHANGE_SUBJECT, recordEdit } from "../server/edit-history.mjs";
import { undoEdit } from "../server/undo-edit.mjs";

let repo;

function git(args, opts = {}) {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  }).trim();
}

function initRepo() {
  repo = mkdtempSync(join(tmpdir(), "edit-history-"));
  execFileSync("git", ["init", "--initial-branch=main", repo], { stdio: "ignore" });
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  writeFileSync(join(repo, "README.md"), "initial\n");
  git(["add", "README.md"]);
  git(["commit", "-m", "initial"]);
}

beforeEach(initRepo);
afterEach(() => repo && rmSync(repo, { recursive: true, force: true }));

describe("recordEdit", () => {
  it("creates anglesite/edits on first call and commits the post-edit file content", async () => {
    expect(() => git(["show-ref", "--verify", "refs/heads/anglesite/edits"])).toThrow();

    writeFileSync(join(repo, "README.md"), "edited\n");
    const sha = await recordEdit(repo, {
      file: "README.md",
      range: { start: 0, end: 7 },
      message: "anglesite: edit README.md",
    });

    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(["rev-parse", "refs/heads/anglesite/edits"])).toBe(sha);
    expect(git(["show", `${sha}:README.md`])).toBe("edited");
  });

  it("leaves the user's HEAD, current branch, and working tree untouched", async () => {
    const headBefore = git(["rev-parse", "HEAD"]);
    const branchBefore = git(["symbolic-ref", "--short", "HEAD"]);

    writeFileSync(join(repo, "README.md"), "edited\n");
    await recordEdit(repo, { file: "README.md", range: { start: 0, end: 7 }, message: "edit" });

    expect(git(["rev-parse", "HEAD"])).toBe(headBefore);
    expect(git(["symbolic-ref", "--short", "HEAD"])).toBe(branchBefore);
    // Working-tree file content is whatever the dispatcher wrote (we mutated it; recordEdit
    // must not have undone that mutation).
    expect(readFileSync(join(repo, "README.md"), "utf-8")).toBe("edited\n");
    // The user's main branch tip is unchanged (no edit commits sneak onto it).
    expect(git(["rev-parse", "main"])).toBe(headBefore);
  });

  it("accumulates: a second recordEdit commits on top of the first", async () => {
    writeFileSync(join(repo, "README.md"), "one\n");
    const a = await recordEdit(repo, { file: "README.md", range: { start: 0, end: 4 }, message: "a" });

    writeFileSync(join(repo, "README.md"), "two\n");
    const b = await recordEdit(repo, { file: "README.md", range: { start: 0, end: 4 }, message: "b" });

    expect(a).not.toBe(b);
    const parents = git(["rev-list", "--parents", "-n", "1", b]).split(/\s+/);
    expect(parents[0]).toBe(b);
    expect(parents[1]).toBe(a);
    expect(git(["show", `${b}:README.md`])).toBe("two");
  });

  it("builds an edit on the version it started from when the file changed elsewhere (Anglesite#2591)", async () => {
    writeFileSync(join(repo, "README.md"), "one\n");
    const first = await recordEdit(repo, {
      file: "README.md", range: { start: 0, end: 4 }, message: "a", before: { "README.md": "initial\n" },
    });
    expect(git(["rev-parse", `${first}^`])).toBe(git(["rev-parse", "HEAD"])); // nothing changed elsewhere

    // Another program's change was copied in; the edit is made on top of it.
    const outside = "changed in another app\n";
    writeFileSync(join(repo, "README.md"), "edited on top\n");
    const second = await recordEdit(repo, {
      file: "README.md", range: { start: 0, end: 4 }, message: "b", before: { "README.md": outside },
    });
    expect(git(["show", `${second}:README.md`])).toBe("edited on top");
    expect(git(["show", `${second}^:README.md`])).toBe(outside.trim());
    expect(git(["log", "-1", "--format=%s", `${second}^`])).toBe(OUTSIDE_CHANGE_SUBJECT);
    expect(git(["rev-parse", `${second}^^`])).toBe(first);

    // Undo takes back the edit only, not the other program's change.
    expect((await undoEdit(repo, { commit: second })).status).toBe("undone");
    expect(readFileSync(join(repo, "README.md"), "utf-8")).toBe(outside);
  });

  it("builds an edit on a file that was added elsewhere", async () => {
    writeFileSync(join(repo, "new.md"), "edited\n");
    const sha = await recordEdit(repo, {
      file: "new.md", range: { start: 0, end: 4 }, message: "a", before: { "new.md": "added elsewhere\n" },
    });
    expect(git(["show", `${sha}^:new.md`])).toBe("added elsewhere");
    expect(git(["show", `${sha}^:README.md`])).toBe("initial");
  });

  it("captures an untracked new file too (not just files already tracked)", async () => {
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src/new.txt"), "fresh content\n");
    const sha = await recordEdit(repo, { file: "src/new.txt", range: { start: 0, end: 0 }, message: "add" });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(["show", `${sha}:src/new.txt`])).toBe("fresh content");
  });

  it("logs the underlying git failure instead of swallowing it silently (#1066)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // No such file on disk — hash-object -w fails, caught by recordEdit's outer try/catch.
      const sha = await recordEdit(repo, {
        file: "does/not/exist.txt",
        range: { start: 0, end: 0 },
        message: "x",
      });
      expect(sha).toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("recordEdit: git operation failed"));
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("returns undefined when projectRoot is not a git repository", async () => {
    const notRepo = mkdtempSync(join(tmpdir(), "not-a-repo-"));
    try {
      writeFileSync(join(notRepo, "x.txt"), "y\n");
      const sha = await recordEdit(notRepo, { file: "x.txt", range: { start: 0, end: 0 }, message: "x" });
      expect(sha).toBeUndefined();
    } finally {
      rmSync(notRepo, { recursive: true, force: true });
    }
  });
});

describe("recordEdit — multi-file (extract-component)", () => {
  it("commits two files (one brand new) onto ONE anglesite/edits commit", async () => {
    mkdirSync(join(repo, "src/components"), { recursive: true });
    writeFileSync(join(repo, "src/components/Hero.astro"), "---\n---\n<Card />\n");
    writeFileSync(join(repo, "src/components/Card.astro"), "---\n---\n<article>New</article>\n");

    const sha = await recordEdit(repo, {
      files: ["src/components/Card.astro", "src/components/Hero.astro"],
      message: "anglesite: extract src/components/Card.astro from src/components/Hero.astro",
    });

    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(["rev-parse", "refs/heads/anglesite/edits"])).toBe(sha);
    expect(git(["show", `${sha}:src/components/Card.astro`])).toBe("---\n---\n<article>New</article>");
    expect(git(["show", `${sha}:src/components/Hero.astro`])).toBe("---\n---\n<Card />");
    // Exactly one commit was created for both files — not two.
    const parents = git(["rev-list", "--parents", "-n", "1", sha]).split(/\s+/);
    expect(parents).toHaveLength(2); // [sha, one parent]
  });

  it("falls back to single-file behavior when files is omitted (back-compat)", async () => {
    writeFileSync(join(repo, "README.md"), "edited\n");
    const sha = await recordEdit(repo, { file: "README.md", range: { start: 0, end: 7 }, message: "edit" });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(["show", `${sha}:README.md`])).toBe("edited");
  });
});

describe("recordEdit — no ambient git identity (#428)", () => {
  it("still commits when the guest has no git config and no GIT_AUTHOR/COMMITTER env", async () => {
    // Reproduces the container guest environment from #428: no ~/.gitconfig, no
    // GIT_AUTHOR_NAME/EMAIL or GIT_COMMITTER_NAME/EMAIL in the ambient environment.
    // `commit-tree` must not depend on either — recordEdit has to supply its own identity.
    git(["config", "--unset", "user.email"]);
    git(["config", "--unset", "user.name"]);
    // Also isolate from this sandbox's own ~/.gitconfig (which sets user.name/email for its
    // unrelated commit-signing needs) and any system config, so the ambient environment matches
    // the container guest in #428: no identity available from config OR env, anywhere.
    const identityKeys = [
      "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
      "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
    ];
    const saved = Object.fromEntries(identityKeys.map((k) => [k, process.env[k]]));
    identityKeys.forEach((k) => delete process.env[k]);
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    process.env.GIT_CONFIG_NOSYSTEM = "1";

    try {
      writeFileSync(join(repo, "README.md"), "edited\n");
      const sha = await recordEdit(repo, {
        file: "README.md",
        range: { start: 0, end: 7 },
        message: "anglesite: edit README.md",
      });

      expect(sha).toMatch(/^[0-9a-f]{40}$/);
      expect(git(["show", `${sha}:README.md`])).toBe("edited");
    } finally {
      identityKeys.forEach((k) => {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      });
    }
  });
});
