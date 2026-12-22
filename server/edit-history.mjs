/**
 * Hidden-branch edit history for the Anglesite-app edit pipeline (#298).
 *
 * Every successful patch from `apply-edit-dispatcher.mjs` calls `recordEdit` here, which
 * commits the post-patch file content onto `refs/heads/anglesite/edits` without touching the
 * user's HEAD, current branch, index, or working tree. The trick is git's plumbing:
 *
 *   - Initialize `anglesite/edits` from `HEAD` on first call.
 *   - Use a *temporary* `GIT_INDEX_FILE` so the real index is untouched.
 *   - `read-tree anglesite/edits` into the temp index, `hash-object -w` the post-patch file,
 *     `update-index --cacheinfo` to stage it, `write-tree`, `commit-tree`, `update-ref`
 *     with CAS (OLDVALUE) so concurrent calls can't lose commits.
 *   - When a file changed outside this pipeline since the last commit here (the app copied in
 *     another program's change), first commit the version the edit started from (`before`), so
 *     the edit's parent always holds what the edit was made on. The app only saves an edit whose
 *     parent matches the site's own file (Anglesite/Anglesite#2591), and undo restores it.
 *
 * Returns the new commit SHA, or `undefined` on any failure — that includes "projectRoot
 * isn't a git repo", "no commits yet on HEAD", "git binary missing", etc. The dispatcher
 * treats `undefined` as "history not recorded; the on-disk patch still landed" and omits
 * `commit` from the `edit-applied` response. Honest about partial success.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANGLESITE_COMMIT_IDENTITY } from "./git-identity.mjs";

const EDITS_REF = "refs/heads/anglesite/edits";

/**
 * Subject of a commit that only catches the branch up with changes made elsewhere. The app
 * matches it (`InProcessEditPersistence`) to tell such a commit from an edit it has to save.
 */
export const OUTSIDE_CHANGE_SUBJECT = "anglesite: outside change";

function runGit(projectRoot, args, env = {}, input = undefined) {
  return execFileSync("git", args, {
    cwd: projectRoot,
    encoding: "utf-8",
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    input,
    env: { ...process.env, ...env },
  }).trim();
}

function tryRunGit(projectRoot, args, env = {}) {
  try { return runGit(projectRoot, args, env); } catch { return undefined; }
}

function isGitRepo(projectRoot) {
  return tryRunGit(projectRoot, ["rev-parse", "--git-dir"]) !== undefined;
}

function formatMessage({ file, files, range, message }) {
  const headline = message && message.trim() ? message.trim() : `anglesite: edit ${file ?? files?.[0]}`;
  // Multi-file commits (currently only extract-component, which adds a brand-new
  // src/components/<Name>.astro alongside patching the file the extraction was made from) have
  // no single meaningful byte range, so the trailer lists every touched path instead.
  if (files && files.length > 1) {
    return `${headline}\n\nfiles:\n${files.map((f) => `  ${f}`).join("\n")}\n`;
  }
  return `${headline}\n\nfile: ${file}\nrange: ${range.start}-${range.end}\n`;
}

/**
 * @param {string} projectRoot
 * @param {{ file: string, range: {start:number,end:number}, message?: string, before?: Record<string, string> }
 *        | { files: string[], message?: string, before?: Record<string, string> }} info
 *   Single-file form (`file`/`range`) is the original, still-default shape every non-extract op
 *   uses. `files` (2+ paths) commits ALL of them onto ONE anglesite/edits commit — used by
 *   extract-component so "one semantic op → one commit" (the invariant every other op already
 *   gets for free) holds for its two-file write too, and so a single `undo_edit` call reverts
 *   the whole op atomically instead of needing one call per touched file.
 *   `before` maps a touched path to its content just before the edit. Leave out a path the edit
 *   created.
 * @returns {Promise<string | undefined>} commit SHA, or undefined on any failure
 */
export async function recordEdit(projectRoot, { file, files, range, message, before = {} }) {
  if (!isGitRepo(projectRoot)) return undefined;
  const fileList = files ?? (file ? [file] : []);
  if (fileList.length === 0) return undefined;

  try {
    // 1. Ensure refs/heads/anglesite/edits exists, initializing from HEAD on first edit.
    const existing = tryRunGit(projectRoot, ["show-ref", "--verify", "--hash", EDITS_REF]);
    if (!existing) {
      const head = tryRunGit(projectRoot, ["rev-parse", "HEAD"]);
      if (!head) return undefined; // empty repo with no commits yet
      runGit(projectRoot, ["update-ref", EDITS_REF, head]);
    }

    // 2. Build the new tree on top of anglesite/edits using a *temporary* index, so the
    //    user's real index stays untouched even if they had staged changes.
    const tmpDir = mkdtempSync(join(tmpdir(), "anglesite-edit-idx-"));
    const tmpIndex = join(tmpDir, "index");
    const env = { GIT_INDEX_FILE: tmpIndex };
    try {
      const tip = runGit(projectRoot, ["rev-parse", EDITS_REF]);
      runGit(projectRoot, ["read-tree", tip], env);
      const stage = (f, blob) =>
        // --cacheinfo lets us add/replace by blob SHA without consulting the working index;
        // --add covers both "replace an existing path" and "add a path new to this tree".
        runGit(projectRoot, ["update-index", "--add", "--cacheinfo", `100644,${blob},${f}`], env);

      let parent = tip;
      let hasOutsideChange = false;
      for (const [f, content] of Object.entries(before)) {
        // --path applies the same attribute filters as hashing the file on disk does.
        const blob = runGit(projectRoot, ["hash-object", "-w", "--stdin", "--path", f], {}, content);
        if (blob === tryRunGit(projectRoot, ["rev-parse", "-q", "--verify", `${tip}:${f}`])) continue;
        stage(f, blob);
        hasOutsideChange = true;
      }
      if (hasOutsideChange) {
        const tree = runGit(projectRoot, ["write-tree"], env);
        parent = runGit(projectRoot, [
          "commit-tree", tree, "-p", tip, "-m", OUTSIDE_CHANGE_SUBJECT,
        ], ANGLESITE_COMMIT_IDENTITY);
      }

      for (const f of fileList) {
        // hash-object -w writes a blob from the on-disk file content into the object DB,
        // regardless of whether `f` is tracked or .gitignored, already existed, or is brand new.
        const blob = runGit(projectRoot, ["hash-object", "-w", "--", f]);
        stage(f, blob);
      }
      const tree = runGit(projectRoot, ["write-tree"], env);
      const commit = runGit(projectRoot, [
        "commit-tree", tree, "-p", parent, "-m", formatMessage({ file, files, range, message }),
      ], ANGLESITE_COMMIT_IDENTITY);
      // CAS update with OLDVALUE so two concurrent recordEdits can't silently clobber each other.
      runGit(projectRoot, ["update-ref", EDITS_REF, commit, tip]);
      return commit;
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } catch (error) {
    // Silent here means a real recordEdit failure is indistinguishable from the routine
    // "no commits yet" / "not a git repo" early returns above — the dispatcher already
    // treats `undefined` as "history not recorded, on-disk patch still landed" and omits
    // `commit` from the edit-applied reply with no error surfaced anywhere else in the
    // pipeline. That silence is exactly why #428 (a missing-identity `commit-tree` failure)
    // went undetected for as long as it did: every edit "succeeded" with no history and no
    // trace. stderr is captured into the app's debug pane alongside the rest of this guest
    // process's output (Anglesite-app CLAUDE.md: "logs are sacred").
    console.error(`recordEdit: git operation failed, edit history not recorded: ${error.message}`);
    return undefined;
  }
}
