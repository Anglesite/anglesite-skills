import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildSecretsBody,
  findDeployProblem,
  listWorkers,
  loadWorkerConfig,
  parseArgs,
  parseCfError,
  parseD1Rows,
  resolveFileArgs,
  type WorkerConfig,
} from "../template/scripts/worker.js";

const template = resolve(__dirname, "../template");
const workers = ["contact", "site"];

describe("the template's Workers", () => {
  it("has one folder for each Worker", () => {
    expect(listWorkers(template)).toEqual([
      "contact", "ecommerce", "forms", "membership", "review", "site", "subscribe",
    ]);
  });

  it.each([
    ["contact", "contact-form"],
    ["ecommerce", "ecommerce-webhooks"],
    ["forms", "forms-handler"],
    ["membership", "anglesite-membership"],
    ["review", "review-form"],
    ["subscribe", "newsletter-subscribe"],
  ])("publishes %s under the name that existing sites have: %s", async (folder, name) => {
    const { worker } = await loadWorkerConfig(folder, template);
    expect(worker.name).toBe(name);
    expect(worker).toMatchObject({ observability: { enabled: true } });
  });

  it("names Worker code that exists", async () => {
    for (const name of listWorkers(template)) {
      const { worker } = (await loadWorkerConfig(name, template)) as WorkerConfig & { worker: { entrypoint: string } };
      expect(() => readFileSync(join(template, "worker", name, worker.entrypoint))).not.toThrow();
    }
  });

  it("publishes dist/ as the scan saw it", () => {
    expect(readFileSync(join(template, "worker/site/vite.config.ts"), "utf-8")).toContain('publicDir: "../../dist"');
  });

  it("has no Wrangler config left", () => {
    const files = [...readdirSync(template), ...readdirSync(join(template, "worker"))];
    expect(files.filter((file) => /wrangler|\.toml$/.test(file))).toEqual([]);
  });
});

describe("loadWorkerConfig", () => {
  let site: string;
  beforeEach(() => {
    site = mkdtempSync(join(tmpdir(), "anglesite-worker-"));
    mkdirSync(join(site, "worker/site"), { recursive: true });
    for (const file of ["worker/site-config.ts", "worker/site/cloudflare.config.ts"]) {
      writeFileSync(join(site, file), readFileSync(join(template, file)));
    }
  });
  afterEach(() => rmSync(site, { recursive: true, force: true }));

  it("takes the name, the account, and the address from .site-config", async () => {
    writeFileSync(
      join(site, ".site-config"),
      "SITE_DOMAIN=example.com\nCF_PROJECT_NAME=my-bakery\nCLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef\n",
    );
    const config = await loadWorkerConfig("site", site);
    expect(config.accountId).toBe("0123456789abcdef0123456789abcdef");
    expect(config.worker.name).toBe("my-bakery");
    expect(config.worker.env?.SITE_URL).toEqual({ type: "text", value: "https://example.com" });
    expect(findDeployProblem("site", config, "my-bakery")).toBeUndefined();
  });

  it("doesn't let a site be published under the template's name", async () => {
    const config = await loadWorkerConfig("site", site);
    expect(config.accountId).toBeUndefined();
    expect(findDeployProblem("site", config, undefined)).toContain("CF_PROJECT_NAME");
  });
});

describe("findDeployProblem", () => {
  it("stops while a binding has a placeholder id", async () => {
    const config = await loadWorkerConfig("membership", template);
    expect(findDeployProblem("membership", config, undefined)).toMatch(/^MEMBERSHIPS in worker\/membership\//);
  });

  it("lets the Workers through that need no set-up", async () => {
    for (const name of ["contact", "ecommerce", "forms", "review", "subscribe"]) {
      expect(findDeployProblem(name, await loadWorkerConfig(name, template), undefined)).toBeUndefined();
    }
  });
});

describe("parseArgs", () => {
  it("parses each command", () => {
    expect(parseArgs(["deploy", "site"], workers)).toEqual({ command: "deploy", worker: "site", dryRun: false });
    expect(parseArgs(["preview", "site", "--dry-run"], workers)).toEqual({ command: "preview", worker: "site", dryRun: true });
    expect(parseArgs(["serve", "contact"], workers)).toEqual({ command: "serve", worker: "contact" });
    expect(parseArgs(["secrets", "contact"], workers)).toEqual({ command: "secrets", worker: "contact", file: undefined });
    expect(parseArgs(["secrets", "contact", "a.json"], workers)).toMatchObject({ file: "a.json" });
    expect(parseArgs(["sql", "contact", "INBOX_DB", "--local", "a.sql"], workers)).toEqual({
      command: "sql", worker: "contact", binding: "INBOX_DB", file: "a.sql", local: true,
    });
    expect(parseArgs(["cf", "site", "workers", "versions", "list"], workers)).toMatchObject({
      args: ["workers", "versions", "list"],
    });
  });

  it("shows the usage for anything else", () => {
    for (const bad of [[], ["deploy"], ["deploy", "site", "--force"], ["cf", "site"], ["sql", "site", "DB"], ["nope", "site"]]) {
      expect(() => parseArgs(bad, workers)).toThrow("Usage:");
    }
  });

  it("names the site's Workers when the name is wrong", () => {
    expect(() => parseArgs(["deploy", "../x"], workers)).toThrow("This site has: contact, site.");
  });
});

describe("resolveFileArgs", () => {
  it("reads a file's path from the site folder", () => {
    expect(resolveFileArgs(["kv", "keys", "put", "a", "--file", "b.json"], "/site")).toEqual([
      "kv", "keys", "put", "a", "--file", resolve("/site", "b.json"),
    ]);
    expect(resolveFileArgs(["--file=b.json", "--title", "file"], "/site")).toEqual([
      `--file=${resolve("/site", "b.json")}`, "--title", "file",
    ]);
  });
});

describe("buildSecretsBody", () => {
  it("makes one request of all the secrets", () => {
    expect(JSON.parse(buildSecretsBody({ A: "1", B: "two" }))).toEqual({
      secrets: {
        A: { name: "A", type: "secret_text", text: "1" },
        B: { name: "B", type: "secret_text", text: "two" },
      },
    });
  });

  it("refuses an empty file and values that aren't text, and never shows a value", () => {
    for (const empty of [{}, [], null, "text"]) expect(() => buildSecretsBody(empty)).toThrow("no secrets");
    expect(() => buildSecretsBody({ OK: "hidden", A: 5, B: "" })).toThrow(/^These secrets have no text value: A, B\.$/);
  });
});

describe("answers from cf", () => {
  it("reads rows from Cloudflare and from the database on this computer", () => {
    expect(parseD1Rows('[{"results":[{"row_id":1}],"success":true}]')).toEqual([{ row_id: 1 }]);
    expect(
      parseD1Rows('[{"success":true,"results":{"columns":["a","b"],"rows":[[1,"x"],[2,null]]}}]'),
    ).toEqual([{ a: 1, b: "x" }, { a: 2, b: null }]);
    expect(parseD1Rows('[{"success":true}]')).toEqual([]);
  });

  it("finds the message in an error", () => {
    const line = '{"error":{"kind":"api","message":"no such table: webmentions: SQLITE_ERROR","status":500}}';
    expect(parseCfError(`Using Worker: x\n\n${line}\n`)).toBe("no such table: webmentions: SQLITE_ERROR");
    expect(parseCfError("  plain text \n")).toBe("plain text");
  });
});
