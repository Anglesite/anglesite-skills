import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  convertAstroConfig,
  convertPackageJson,
  convertWorkflow,
  findDifferences,
  parseJsonc,
  parseToml,
  planMove,
  planSiteConfig,
  readWranglerFiles,
  toSettings,
} from "../scripts/migrate-to-cf.mjs";
import { loadWorkerConfig } from "../template/scripts/worker.js";

const root = resolve(__dirname, "..");
const script = join(root, "scripts/migrate-to-cf.mjs");
/** The settings files of a new site, as five older versions of the template shipped them. */
const fixtures = join(__dirname, "fixtures/wrangler-sites");
const versions = readdirSync(fixtures).sort();

let site: string;
beforeEach(() => {
  site = mkdtempSync(join(tmpdir(), "anglesite-move-"));
});
afterEach(() => rmSync(site, { recursive: true, force: true }));

const write = (file: string, text: string) => {
  mkdirSync(join(site, file, ".."), { recursive: true });
  writeFileSync(join(site, file), text);
};
const read = (file: string) => readFileSync(join(site, file), "utf-8");
const edit = (file: string, change: (text: string) => string) => {
  const text = change(read(file));
  expect(text).not.toBe(read(file));
  write(file, text);
};
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: site, stdio: "pipe" });
const commit = () => {
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "before");
};
const run = (command: string, ...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, command, site, ...args], { encoding: "utf-8" });
  return { status, output: stdout + stderr };
};

const LIVE = "SITE_DOMAIN=example.com\nCF_PROJECT_NAME=my-bakery\nCLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef\n";

/** A site as a template version made it, published as my-bakery. */
function oldSite(version: string) {
  cpSync(join(fixtures, version), site, { recursive: true });
  edit("wrangler.jsonc", (text) => text.replace('"name": "anglesite-site"', '"name": "my-bakery"'));
  write(".site-config", LIVE);
  write(".gitignore", "dist\n");
}

/** What the skills do: switch on every block that ships commented out, and fill in ids. */
function setUpEverything() {
  let n = 0;
  const id = () => `${String(++n).padStart(8, "0")}-1111-4111-8111-111111111111`;
  edit("wrangler.jsonc", (text) =>
    `${text}\n`
      .replace(/^(\s*)\/\/ (\s*["{}\]])/gm, "$1$2")
      .replace(/REPLACE_WITH_\w+/g, id)
      .replace(/(?<="database_id": )""/g, () => `"${id()}"`)
      .replace('"bucket_name": ""', '"bucket_name": "micropub-media"'),
  );
  for (const file of readdirSync(join(site, "worker"))) {
    const text = read(`worker/${file}`);
    write(`worker/${file}`, text.replace(/^# (\[\[d1_databases\]\]|binding = "INBOX_DB"|database_\w+ = )/gm, "$1").replace(/REPLACE_WITH_\w+/g, id));
  }
}

/** The differences between the old files and the new configs, as `verify` finds them. */
async function differences() {
  const before = readWranglerFiles((file: string) => {
    const shown = spawnSync("git", ["show", `HEAD:./${file}`], { cwd: site, encoding: "utf-8" });
    return shown.status === 0 ? shown.stdout : undefined;
  });
  const found: string[] = [];
  for (const { worker, raw } of before) {
    found.push(...findDifferences(toSettings(raw, worker), raw, await loadWorkerConfig(worker, site), worker).map((d: string) => `${worker}: ${d}`));
  }
  return found;
}

describe.each(versions)("a site from template %s", (version) => {
  it("moves with every binding, and leaves nothing to do by hand", async () => {
    oldSite(version);
    setUpEverything();
    commit();
    expect(run("check").output).toContain("It can move to cf.");
    const { status, output } = run("convert");
    expect(output).not.toContain("by hand");
    expect(status).toBe(0);
    expect(await differences()).toEqual([]);

    const { accountId, worker } = await loadWorkerConfig("site", site);
    expect(worker.name).toBe("my-bakery");
    expect(accountId).toBe("0123456789abcdef0123456789abcdef");
    expect(worker.assets?.runWorkerFirst).toContain("!/images/*");

    const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: site, encoding: "utf-8" }).split("\n").filter((file) => file && existsSync(join(site, file)));
    expect(files.filter((file) => /wrangler|\.toml$/.test(file))).toEqual([]);
    for (const file of ["package.json", "astro.config.ts"]) expect(read(file)).not.toMatch(/wrangler|astrojs\/cloudflare|prerenderByDefault/i);
    expect(read(".gitignore")).toBe("dist\n.cloudflare\n");
    expect(run("check").output).toContain("There is nothing to move.");
  });

  it("moves as it was scaffolded, and switches nothing on", async () => {
    oldSite(version);
    commit();
    expect(run("convert").status).toBe(0);
    const { worker } = await loadWorkerConfig("site", site);
    expect(Object.keys(worker.env ?? {}).sort()).toEqual(["ASSETS", "SITE_URL"]);
    expect((worker as any).triggers.map((trigger: any) => trigger.type)).toEqual(["scheduled"]);
  });
});

describe("the owner's own settings", () => {
  const newest = versions.at(-1)!;
  beforeEach(() => oldSite(newest));

  it("keeps them", async () => {
    edit("wrangler.jsonc", (text) =>
      text
        .replace('"SITE_URL": ""', '"SITE_URL": "https://www.example.org", "CONSENT_GEO": "true", "LIMITS": { "a": 1 }')
        .replace('"compatibility_date": "2026-03-17"', '"compatibility_date": "2025-06-01"')
        .replace(/"run_worker_first": \[[^\]]*\]/, '"run_worker_first": ["/*", "!/downloads/*"], "html_handling": "drop-trailing-slash"')
        .replace('"crons": ["0 */6 * * *"]', '"crons": ["0 3 * * *", "0 4 * * 1"]')
        .replace('"durable_objects"', '"kv_namespaces": [{ "binding": "CACHE", "id": "abc" }],\n  "routes": [{ "pattern": "example.com", "custom_domain": true }],\n  "durable_objects"'),
    );
    edit("worker/wrangler.toml", (text) => text.replace('name = "contact-form"', 'name = "bakery-contact" # renamed'));
    commit();
    expect(run("convert")).toMatchObject({ status: 0 });
    expect(await differences()).toEqual([]);

    const { worker } = (await loadWorkerConfig("site", site)) as any;
    expect(worker.env).toMatchObject({
      SITE_URL: { type: "text", value: "https://www.example.org" },
      CONSENT_GEO: { type: "text", value: "true" },
      LIMITS: { type: "json", value: { a: 1 } },
      CACHE: { type: "kv", id: "abc" },
    });
    expect(worker.assets).toEqual({ runWorkerFirst: ["/*", "!/downloads/*"], htmlHandling: "drop-trailing-slash" });
    expect(worker.domains).toEqual(["example.com"]);
    expect(worker.triggers.map((trigger: any) => trigger.schedule)).toEqual(["0 3 * * *", "0 4 * * 1"]);
    // The passkey store reads `ctx.exports`, which is newer than this date.
    expect(worker.compatibilityDate).toBe("2025-06-01");
    expect(worker.compatibilityFlags).toContain("enable_ctx_exports");
    expect((await loadWorkerConfig("contact", site)).worker.name).toBe("bakery-contact");
  });

  it("uses the name of the live site when .site-config has another one", () => {
    write(".site-config", LIVE.replace("my-bakery", "typo"));
    commit();
    expect(run("convert").output).toContain(".site-config: CF_PROJECT_NAME");
    expect(read(".site-config")).toBe(LIVE);
  });
});

describe("what stops the move", () => {
  beforeEach(() => oldSite(versions.at(-1)!));

  const expectStop = (reason: string) => {
    const before = git("status", "--porcelain").toString();
    const { status, output } = run("convert");
    expect(output).toContain("Nothing was changed.");
    expect(output).toContain(reason);
    expect(status).toBe(1);
    expect(git("status", "--porcelain").toString()).toBe(before);
  };

  it("a setting with no equal, until someone takes it on by hand", () => {
    edit("wrangler.jsonc", (text) => text.replace('"vars": {', '"services": [{ "binding": "API", "service": "api" }],\n  "vars": {'));
    commit();
    expectStop('wrangler.jsonc: "services" has no automatic equal.');
    const { status, output } = run("convert", "--by-hand", "services");
    expect(status).toBe(0);
    expect(output).toContain('add the equal of "services" from wrangler.jsonc');
  });

  it("a Durable Object or a migration of the owner's own", () => {
    edit("wrangler.jsonc", (text) => text.replace('{ "tag": "v1", "new_sqlite_classes": ["WebAuthnObject"] }', '{ "tag": "v1", "new_sqlite_classes": ["WebAuthnObject"] }, { "tag": "v2", "new_classes": ["Counter"] }'));
    commit();
    expectStop('"migrations.v2"');
  });

  it("a page that runs on a server", () => {
    write("src/pages/api/hello.ts", "export const prerender = false;\nexport const GET = () => new Response('hi');\n");
    commit();
    expectStop("src/pages/api/hello.ts runs on a server for each visit.");
  });

  it("two different accounts", () => {
    edit("wrangler.jsonc", (text) => text.replace('"name": "my-bakery",', '"name": "my-bakery",\n  "account_id": "ffffffffffffffffffffffffffffffff",'));
    commit();
    expectStop("two different Cloudflare accounts");
  });

  it("files that are not committed, or no git at all", () => {
    expect(run("convert").output).toContain("not a git repository");
    expect(existsSync(join(site, "wrangler.jsonc"))).toBe(true);
    commit();
    write("new.txt", "x");
    expectStop("Some files are not committed.");
  });

  it("a Wrangler file that can't be read", () => {
    edit("worker/wrangler.toml", (text) => `${text}\nlist = [\n  1\n]\n`);
    commit();
    expectStop("worker/wrangler.toml: line");
  });
});

describe("planMove", () => {
  it("has nothing to do for a site with no Cloudflare settings", () => {
    write("package.json", '{ "name": "x" }\n');
    expect(planMove(site).state).toBe("none");
  });
});

describe("verify", () => {
  it("names each difference", async () => {
    oldSite(versions.at(-1)!);
    setUpEverything();
    commit();
    run("convert");
    edit("worker/site/cloudflare.config.ts", (text) =>
      text.replace(/^ *MEDIA: .*\n/m, "").replace('name: "micropub", id: "0', 'name: "micropub", id: "9').replace(/^ *triggers\.queue.*\n/m, ""),
    );
    expect(await differences()).toEqual(["site: MICROPUB_DB is different", "site: MEDIA is missing", "site: the trigger webmention-queue is missing"]);
  });
});

describe("parseJsonc", () => {
  it("leaves strings alone, and allows comments and trailing commas", () => {
    expect(parseJsonc('{ // a\n "url": "https://x.test/a,]", /* b */ "quote": "say \\"hi\\" // no",\n "list": [1, 2, /* c */ ], // d\n}')).toEqual({
      url: "https://x.test/a,]",
      quote: 'say "hi" // no',
      list: [1, 2],
    });
  });
});

describe("parseToml", () => {
  it("reads tables, arrays of tables, and one-line values", () => {
    expect(
      parseToml(
        'name = "a#b" # note\n\n[observability]\nenabled = true\nhead_sampling_rate = 1.0\n[[kv_namespaces]]\nbinding = \'A\'\n[[kv_namespaces]]\nbinding = "B"\n[vars]\nN = 1_000\nL = ["x", "y",]\nT = { a = 1, b = "c" }\n[env.staging.vars]\nX = "1"\n',
      ),
    ).toEqual({
      name: "a#b",
      observability: { enabled: true, head_sampling_rate: 1 },
      kv_namespaces: [{ binding: "A" }, { binding: "B" }],
      vars: { N: 1000, L: ["x", "y"], T: { a: 1, b: "c" } },
      env: { staging: { vars: { X: "1" } } },
    });
  });

  it("stops at what it can't read", () => {
    for (const bad of ["a = [", "a = 1979-05-27", 'a = """x', "[a]]", "just text"]) expect(() => parseToml(bad)).toThrow("line 1 can't be read");
  });
});

describe("the site's other files", () => {
  const templatePackage = readFileSync(join(root, "template/package.json"), "utf-8");

  it("keeps the owner's packages and scripts in package.json", () => {
    const { text, byHand } = convertPackageJson(
      JSON.stringify({
        scripts: { deploy: "npm run build && wrangler deploy && ./notify.sh", logs: "wrangler tail", mine: "echo" },
        dependencies: { "@astrojs/cloudflare": "1", three: "1" },
        devDependencies: { wrangler: "4" },
      }),
      templatePackage,
    );
    const pkg = JSON.parse(text);
    expect(pkg.dependencies).toEqual({ three: "1" });
    expect(Object.keys(pkg.devDependencies)).toEqual(["@cloudflare/vite-plugin", "cf", "vite"]);
    expect(pkg.scripts).toMatchObject({ deploy: "npm run build && wrangler deploy && ./notify.sh", mine: "echo" });
    expect(byHand).toHaveLength(2);
  });

  it("points out what is left in a changed astro.config.ts", () => {
    const { byHand } = convertAstroConfig('import node from "@astrojs/node";\nexport default defineConfig({\n  output: "server",\n  redirects: { "/a": "/b" },\n  adapter: node({ mode: "standalone" }),\n});\n');
    expect(byHand.join("\n")).toMatch(/adapter[\s\S]*output[\s\S]*redirects/);
  });

  it("makes the GitHub workflow scan, and publish with the site's script", () => {
    const old = readFileSync(join(fixtures, "1.11.0/.github/workflows/deploy.yml"), "utf-8");
    const { text, byHand } = convertWorkflow(old);
    expect(byHand).toEqual([]);
    expect(text.indexOf("run: npm run predeploy")).toBeGreaterThan(0);
    expect(text.indexOf("run: npm run ai-worker -- deploy site")).toBeGreaterThan(text.indexOf("run: npm run predeploy"));
    expect(text).not.toContain("wrangler");
  });

  it("writes the template's name only for a site that is live under it", () => {
    const name = "anglesite-site";
    expect(planSiteConfig("SITE_NAME=x\n", { name }).text).toBe("SITE_NAME=x\n");
    expect(planSiteConfig("CLOUDFLARE_ACCOUNT_ID=abc\n", { name }).text).toBe("CLOUDFLARE_ACCOUNT_ID=abc\nCF_PROJECT_NAME=anglesite-site\n");
  });
});
