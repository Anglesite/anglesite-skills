import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, normalize, relative, sep } from "node:path";

/**
 * Content hash, not a git SHA: apply_edit commits land on the hidden
 * anglesite/edits branch without moving HEAD, so a repo-level SHA would stay
 * constant across edits — useless as a staleness token. Hashing the file
 * content means the version changes exactly when the model's source does.
 */
export function fileVersion(source) {
  return "sha256:" + createHash("sha256").update(source).digest("hex").slice(0, 12);
}

export class FileVersionError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "FileVersionError";
    this.reason = reason;
  }
}

function escapesRoot(root, target) {
  const rel = relative(root, target);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/**
 * The `baseVersion` for a file that has no model tool of its own — e.g.
 * `src/styles/global.css`, which `setDesignToken` guards with a content hash
 * (#443). Same hash every resolver re-checks, so a client can fetch it, send
 * the op, and only see `stale` if the file really changed in between.
 * Confined to the project root, symlinks included; returns only the hash.
 */
export function readFileVersion(projectRoot, relPath) {
  if (
    typeof relPath !== "string" ||
    relPath === "" ||
    isAbsolute(relPath) ||
    normalize(relPath).split(/[\\/]/)[0] === ".."
  ) {
    throw new FileVersionError("invalid-input", `not a project-relative path: ${relPath}`);
  }
  let source;
  try {
    const root = realpathSync(projectRoot);
    const real = realpathSync(join(root, relPath));
    if (escapesRoot(root, real)) {
      throw new FileVersionError("invalid-input", `${relPath} resolves outside the project`);
    }
    source = readFileSync(real, "utf-8");
  } catch (err) {
    if (err instanceof FileVersionError) throw err;
    throw new FileVersionError("read-failed", `read ${relPath}: ${err.message}`);
  }
  return { path: relPath, version: fileVersion(source) };
}
