import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { runScan } from "../template/scripts/pre-deploy-check.js";

// The files that are scanned must be the files that are published. npm runs
// `predeploy` before `deploy`, so the build belongs in `predeploy`, ahead of
// the scan: a build inside `deploy` would publish files nobody scanned.

const root = resolve(__dirname, "..");
const hook = join(root, "scripts/pre-deploy-check.sh");
const hasJq = spawnSync("jq", ["--version"]).status === 0;

describe("template deploy order", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "template/package.json"), "utf-8"));

  it("builds, then scans, in predeploy", () => {
    const build = scripts.predeploy.indexOf("npm run build");
    const scan = scripts.predeploy.indexOf("scripts/pre-deploy-check.ts");
    expect(build).toBeGreaterThanOrEqual(0);
    expect(scan).toBeGreaterThan(build);
    // `&&`, not `;`: a failed build or scan must stop the deploy.
    expect(scripts.predeploy).toMatch(/^npm run build && /);
  });

  it("doesn't build again in deploy, after the scan", () => {
    expect(scripts.deploy).not.toContain("build");
  });

  it("scans in the GitHub deploy workflow before it publishes", () => {
    const workflow = readFileSync(join(root, "template/.github/workflows/deploy.yml"), "utf-8");
    const scan = workflow.indexOf("run: npm run predeploy");
    expect(scan).toBeGreaterThan(0);
    expect(workflow.search(/run: npm run ai-worker -- deploy site/)).toBeGreaterThan(scan);
  });
});

describe("token scan of Worker configs", () => {
  const leak = "TOKEN_SIGNING_KEY: 'abcdefghijklmnop0123456789'";
  let site: string;

  beforeEach(() => {
    site = mkdtempSync(join(tmpdir(), "anglesite-scan-order-"));
    write("dist/index.html", "<!doctype html><h1>Hello</h1>");
    write(".site-config", "SITE_NAME=Test\n");
  });
  afterEach(() => rmSync(site, { recursive: true, force: true }));

  function write(rel: string, contents: string) {
    mkdirSync(join(site, rel, ".."), { recursive: true });
    writeFileSync(join(site, rel), contents);
  }

  function push(command = "git push origin main") {
    const result = spawnSync("bash", [hook], {
      cwd: site,
      input: JSON.stringify({ tool_input: { command } }),
      encoding: "utf-8",
    });
    expect(result.status).toBe(0);
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
  }

  const configs = ["wrangler.jsonc", "wrangler.toml", "cloudflare.config.ts", "worker/site/cloudflare.config.ts"];

  it.each(configs)("flags a secret committed in %s", (config) => {
    write(config, leak);
    expect(runScan({ siteDir: site }).failures.map((f) => f.file)).toEqual([config]);
  });

  it("skips a Worker's own build output", () => {
    write("worker/site/.cloudflare/output/v1/workers/default/bundle/index.js", leak);
    expect(runScan({ siteDir: site }).ok).toBe(true);
  });

  describe.skipIf(!hasJq)("push hook", () => {
    it("lets a clean site through", () => {
      expect(push()).toBeNull();
    });

    it.each(configs)("stops a push with a secret in %s", (config) => {
      write(config, leak);
      expect(push()?.permissionDecision).toBe("deny");
    });

    it("skips a Worker's own build output", () => {
      write("worker/site/.cloudflare/output/v1/workers/default/bundle/index.js", leak);
      expect(push()).toBeNull();
    });

    it("stops a push to main when the site isn't built", () => {
      rmSync(join(site, "dist"), { recursive: true });
      const decision = push();
      expect(decision?.permissionDecision).toBe("deny");
      expect(decision?.permissionDecisionReason).toContain("npm run build");
    });

    it("lets other branches, and projects that aren't Anglesite sites, through", () => {
      rmSync(join(site, "dist"), { recursive: true });
      expect(push("git push origin draft")).toBeNull();
      rmSync(join(site, ".site-config"));
      expect(push()).toBeNull();
    });
  });
});
