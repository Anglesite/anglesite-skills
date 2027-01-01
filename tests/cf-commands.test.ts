import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { listWorkers } from "../template/scripts/worker.js";

// Sites have no Wrangler: a command that starts it would make `npx` download a
// tool that reads none of the site's settings. And `cf` outside a Worker's
// folder doesn't know which account the site lives in.

const root = resolve(__dirname, "..");
const files = execFileSync("git", ["ls-files", "skills", ":(glob)docs/*.md", "docs/platforms", "template"], { cwd: root, encoding: "utf-8" })
  .split("\n")
  .filter((file) => /\.(md|ts|js|mjs|json|ya?ml)$/.test(file) && !file.endsWith("package-lock.json"));
const workers = listWorkers(join(root, "template"));

/** Every match of `pattern` in the files that owners and skills use, as `file: match`. */
const find = (pattern: RegExp) =>
  files.flatMap((file) =>
    [...readFileSync(join(root, file), "utf-8").matchAll(pattern)].map((match) => ({ file, match })),
  );

describe("Cloudflare commands in skills and docs", () => {
  it("never start Wrangler", () => {
    expect(find(/npx wrangler|wrangler (deploy|secret|login|whoami|d1|kv|r2|queues|versions|tail|rollback)\b/g).map(({ file, match }) => `${file}: ${match[0]}`)).toEqual([]);
  });

  it("run cf with the site's account, except to sign in, list accounts, or search", () => {
    const direct = find(/npx cf (?!auth (?:login|whoami|\*)|accounts list\b|cli search\b)[a-z*][^\n`]*/g);
    expect(direct.map(({ file, match }) => `${file}: ${match[0]}`)).toEqual([]);
  });

  it("name a Worker that the template has", () => {
    const named = find(/npm run ai-worker -- (?:deploy|preview|serve|secrets|sql|cf) ([^\s`)]+)/g);
    expect(named.length).toBeGreaterThan(20);
    const wrong = named.filter(({ match }) => !match[1].startsWith("<") && !workers.includes(match[1]) && match[1] !== "…");
    expect(wrong.map(({ file, match }) => `${file}: ${match[0]}`)).toEqual([]);
  });
});
