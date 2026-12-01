import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  parseArgs,
  stripJsonc,
  checkSetup,
  checkExperiments,
  formatChecks,
  lookbackDays,
  fetchEventRows,
  buildResultsReport,
  probeAssignments,
  formatProbe,
  CHECK_USER_AGENT,
  RUN_WORKER_FIRST,
  resolveAccountId,
  type ProjectFiles,
} from "../template/scripts/ab-cli.js";
import type { ExperimentDefinition } from "../template/scripts/experiments.js";

const template = (path: string) =>
  readFileSync(resolve(__dirname, "../template", path), "utf-8");

const exp: ExperimentDefinition = {
  id: "homepage-hero",
  name: "Homepage headline",
  page: "/",
  variants: ["control", "variant-a"],
  weights: [0.5, 0.5],
  metric: "contact-form-submit",
  active: true,
};

/** The shipped template, with the experiment bindings switched on. */
function provisionedFiles(overrides: Partial<ProjectFiles> = {}): ProjectFiles {
  const wrangler = template("wrangler.jsonc")
    .replace(/\/\/ ("kv_namespaces": \[)\n\s*\/\/ (.*)\n\s*\/\/ (\],)/, "$1 $2 $3")
    .replace(/\/\/ ("analytics_engine_datasets": \[)\n\s*\/\/ (.*)\n\s*\/\/ (\],)/, "$1 $2 $3")
    .replace("REPLACE_WITH_EXPERIMENTS_KV_ID", "0123456789abcdef0123456789abcdef");
  return {
    wrangler,
    astroConfig: template("astro.config.ts"),
    workerEntry: template("worker/site-entry.js"),
    baseLayout: template("src/layouts/BaseLayout.astro"),
    experimentsJson: JSON.stringify([exp]),
    exists: () => true,
    ...overrides,
  };
}

describe("parseArgs", () => {
  it("parses each command", () => {
    expect(parseArgs(["check"])).toEqual({ command: "check", id: undefined, flags: {} });
    expect(parseArgs(["verify", "--url", "http://localhost:8787"]).flags.url).toBe(
      "http://localhost:8787",
    );
    expect(parseArgs(["results", "homepage-hero", "--days", "7"])).toEqual({
      command: "results",
      id: "homepage-hero",
      flags: { days: "7" },
    });
    expect(parseArgs(["conclude", "x", "--winner", "control", "--notes", "kept it"]).flags).toEqual(
      { winner: "control", notes: "kept it" },
    );
  });

  it("parses cleanup, which takes an id and no flags", () => {
    expect(parseArgs(["cleanup", "homepage-hero"])).toEqual({
      command: "cleanup",
      id: "homepage-hero",
      flags: {},
    });
    expect(() => parseArgs(["cleanup"])).toThrow(/Usage/);
    expect(() => parseArgs(["cleanup", "x", "--winner", "control"])).toThrow(/Usage/);
  });

  it("rejects unknown commands, missing ids, unknown flags, and a missing winner", () => {
    expect(() => parseArgs([])).toThrow(/Usage/);
    expect(() => parseArgs(["start"])).toThrow(/Usage/);
    expect(() => parseArgs(["results"])).toThrow(/Usage/);
    expect(() => parseArgs(["check", "extra"])).toThrow(/Usage/);
    expect(() => parseArgs(["check", "--url", "x"])).toThrow(/Usage/);
    expect(() => parseArgs(["verify", "--url"])).toThrow(/Usage/);
    expect(() => parseArgs(["conclude", "x"])).toThrow(/Usage/);
  });
});

describe("stripJsonc", () => {
  it("removes comments and trailing commas but leaves strings alone", () => {
    const text = `{
      // line comment
      "url": "https://example.com/a", /* block */
      "quote": "say \\"hi\\" // not a comment",
      "list": [1, 2,],
    }`;
    expect(JSON.parse(stripJsonc(text))).toEqual({
      url: "https://example.com/a",
      quote: 'say "hi" // not a comment',
      list: [1, 2],
    });
  });

  it("parses the shipped wrangler.jsonc", () => {
    const config = JSON.parse(stripJsonc(template("wrangler.jsonc")));
    expect(config.main).toBe("worker/site-entry.js");
  });
});

describe("checkSetup", () => {
  it("passes on the template once the bindings are switched on", () => {
    expect(checkSetup(provisionedFiles()).filter((check) => !check.ok)).toEqual([]);
  });

  it("reports exactly the two bindings as missing on a freshly scaffolded site", () => {
    const missing = checkSetup(provisionedFiles({ wrangler: template("wrangler.jsonc") }))
      .filter((check) => !check.ok)
      .map((check) => check.label);
    expect(missing).toHaveLength(2);
    expect(missing[0]).toMatch(/EXPERIMENTS/);
    expect(missing[1]).toMatch(/ANALYTICS/);
  });

  it("does not accept the placeholder KV id", () => {
    const wrangler = provisionedFiles().wrangler!.replace(
      "0123456789abcdef0123456789abcdef",
      "REPLACE_WITH_EXPERIMENTS_KV_ID",
    );
    const failing = checkSetup(provisionedFiles({ wrangler })).filter((check) => !check.ok);
    expect(failing.map((check) => check.label).join()).toMatch(/EXPERIMENTS/);
  });

  it("flags a site whose Worker would never see page requests", () => {
    const wrangler = provisionedFiles().wrangler!.replace(
      /"run_worker_first": \[[^\]]*\]/,
      '"html_handling": "auto-trailing-slash"',
    );
    const failing = checkSetup(provisionedFiles({ wrangler })).filter((check) => !check.ok);
    expect(failing).toHaveLength(1);
    expect(failing[0].fix).toContain(`"run_worker_first": ${RUN_WORKER_FIRST}`);
  });

  it("does not accept a run_worker_first list that leaves pages out", () => {
    const wrangler = provisionedFiles().wrangler!.replace(
      /"run_worker_first": \[[^\]]*\]/,
      '"run_worker_first": ["/api/*"]',
    );
    const failing = checkSetup(provisionedFiles({ wrangler })).filter((check) => !check.ok);
    expect(failing).toHaveLength(1);
  });

  it("flags files an older scaffold is missing, with the update skill as the fix", () => {
    const failing = checkSetup(
      provisionedFiles({
        astroConfig: "export default defineConfig({ output: 'static' });",
        workerEntry: "export default { fetch() {} };",
        baseLayout: "<html></html>",
        exists: () => false,
      }),
    ).filter((check) => !check.ok);
    expect(failing).toHaveLength(4);
    expect(failing.filter((check) => check.fix?.includes("/anglesite:update"))).toHaveLength(3);
  });

  it("stops at an unreadable wrangler.jsonc", () => {
    expect(checkSetup(provisionedFiles({ wrangler: undefined }))).toHaveLength(1);
    expect(checkSetup(provisionedFiles({ wrangler: "{ nope" }))[0].ok).toBe(false);
  });
});

describe("checkExperiments", () => {
  it("is fine with no experiments.json", () => {
    const checks = checkExperiments(provisionedFiles({ experimentsJson: undefined }));
    expect(checks.every((check) => check.ok)).toBe(true);
  });

  it("confirms each active variant's page exists", () => {
    const checks = checkExperiments(provisionedFiles());
    expect(checks).toEqual([
      { ok: true, label: '"homepage-hero" on /: src/pages/ab/homepage-hero/variant-a.astro exists' },
    ]);
  });

  it("fails when a variant page is missing", () => {
    const [check] = checkExperiments(provisionedFiles({ exists: () => false }));
    expect(check.ok).toBe(false);
    expect(check.fix).toContain("src/pages/ab/homepage-hero/variant-a.astro");
  });

  it("does not require pages for inactive experiments", () => {
    const checks = checkExperiments(
      provisionedFiles({
        experimentsJson: JSON.stringify([{ ...exp, active: false }]),
        exists: () => false,
      }),
    );
    expect(checks.every((check) => check.ok)).toBe(true);
  });

  it("surfaces validation errors and broken JSON", () => {
    const invalid = checkExperiments(
      provisionedFiles({ experimentsJson: JSON.stringify([{ ...exp, weights: [0.9, 0.9] }]) }),
    );
    expect(invalid[0].ok).toBe(false);
    expect(invalid[0].label).toMatch(/add up to 1/);
    expect(checkExperiments(provisionedFiles({ experimentsJson: "[" }))[0].ok).toBe(false);
  });
});

describe("formatChecks", () => {
  it("prints each failure with its fix", () => {
    const text = formatChecks("Site setup", [
      { ok: true, label: "one" },
      { ok: false, label: "two", fix: "do this" },
    ]);
    expect(text).toBe("Site setup\n  ok       one\n  MISSING  two\n           -> do this");
  });
});

describe("lookbackDays", () => {
  const now = new Date("2026-03-21T12:00:00Z");

  it("covers the whole test when the start date is known", () => {
    expect(lookbackDays("2026-03-01", now)).toBe(22);
  });

  it("falls back to 14 days without a usable start date", () => {
    expect(lookbackDays(undefined, now)).toBe(14);
    expect(lookbackDays("soon", now)).toBe(14);
  });

  it("is capped by Analytics Engine retention and honours an override", () => {
    expect(lookbackDays("2025-01-01", now)).toBe(90);
    expect(lookbackDays("2026-03-01", now, 7)).toBe(7);
    expect(lookbackDays("2026-03-01", now, 400)).toBe(90);
    expect(lookbackDays("2026-03-01", now, Number("x"))).toBe(22);
  });
});

describe("resolveAccountId", () => {
  it("prefers CF_ACCOUNT_ID from .env", () => {
    expect(resolveAccountId("CF_ACCOUNT_ID=from-env", "CLOUDFLARE_ACCOUNT_ID=from-deploy")).toBe(
      "from-env",
    );
  });

  it("falls back to the id the deploy skill saved in .site-config", () => {
    expect(resolveAccountId("CF_API_TOKEN=x", "SITE_NAME=Farm\nCLOUDFLARE_ACCOUNT_ID=from-deploy")).toBe(
      "from-deploy",
    );
  });

  it("is undefined when neither file has it", () => {
    expect(resolveAccountId("", "SITE_NAME=Farm")).toBeUndefined();
  });
});

describe("fetchEventRows", () => {
  it("posts the SQL as plain text with the bearer token and returns the rows", async () => {
    const rows = [{ variant: "control", event: "impression", events: "5" }];
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: rows })));
    const result = await fetchEventRows({
      accountId: "acct",
      token: "secret",
      sql: "SELECT 1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual(rows);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/acct/analytics_engine/sql");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("SELECT 1");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret");
  });

  it("returns no rows when the dataset has no data yet", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ meta: [] }))) as typeof fetch;
    expect(await fetchEventRows({ accountId: "a", token: "t", sql: "", fetchImpl })).toEqual([]);
  });

  it("throws Cloudflare's message on failure, without the token", async () => {
    const fetchImpl = (async () =>
      new Response("Authentication error", { status: 403 })) as typeof fetch;
    const call = fetchEventRows({ accountId: "a", token: "secret", sql: "", fetchImpl });
    await expect(call).rejects.toThrow(/HTTP 403: Authentication error/);
    await expect(call).rejects.not.toThrow(/secret/);
  });
});

describe("buildResultsReport", () => {
  it("names a clear winner in plain language", () => {
    const { text, verdict } = buildResultsReport(
      exp,
      [
        { name: "control", impressions: 2000, conversions: 60 },
        { name: "variant-a", impressions: 2000, conversions: 140 },
      ],
      14,
    );
    expect(verdict).toBe("variant-a");
    expect(text).toContain("Homepage headline — / — last 14 days");
    expect(text).toContain("original   2000 visitors, 60 contact-form-submit (3.0%)");
    expect(text).toContain("variant-a  2000 visitors, 140 contact-form-submit (7.0%)");
    expect(text).toContain("variant-a is outperforming the original");
    expect(text).toContain("Verdict: variant-a");
    expect(text).not.toContain("Early read");
    expect(text).not.toContain("Warning");
  });

  it("reports the original winning", () => {
    const { verdict, text } = buildResultsReport(
      exp,
      [
        { name: "control", impressions: 2000, conversions: 200 },
        { name: "variant-a", impressions: 2000, conversions: 80 },
      ],
      14,
    );
    expect(verdict).toBe("control");
    expect(text).toContain("The original is performing better");
  });

  it("stays inconclusive and flags an early read on thin data", () => {
    const { verdict, text } = buildResultsReport(
      exp,
      [
        { name: "control", impressions: 20, conversions: 1 },
        { name: "variant-a", impressions: 22, conversions: 2 },
      ],
      3,
    );
    expect(verdict).toBe("inconclusive");
    expect(text).toContain("Too close to call");
    expect(text).toContain("Early read");
  });

  it("says so when nothing has been recorded", () => {
    const { verdict, text } = buildResultsReport(
      exp,
      [
        { name: "control", impressions: 0, conversions: 0 },
        { name: "variant-a", impressions: 0, conversions: 0 },
      ],
      1,
    );
    expect(verdict).toBe("no-data");
    expect(text).toContain("No visitors recorded yet");
    expect(text).toContain("last 1 day\n");
  });

  it("warns when the traffic split does not match the weights", () => {
    const { text } = buildResultsReport(
      exp,
      [
        { name: "control", impressions: 1400, conversions: 40 },
        { name: "variant-a", impressions: 600, conversions: 20 },
      ],
      14,
    );
    expect(text).toContain("traffic split does not match");
  });

  it("is inconclusive when two variants both beat the original", () => {
    const three = { ...exp, variants: ["control", "variant-a", "variant-b"], weights: [0.34, 0.33, 0.33] };
    const { verdict } = buildResultsReport(
      three,
      [
        { name: "control", impressions: 3000, conversions: 60 },
        { name: "variant-a", impressions: 3000, conversions: 200 },
        { name: "variant-b", impressions: 3000, conversions: 210 },
      ],
      14,
    );
    expect(verdict).toBe("inconclusive");
  });
});

describe("probeAssignments", () => {
  function fakeSite(sequence: (string | null)[]) {
    let call = 0;
    return vi.fn(async () => {
      const variant = sequence[Math.min(call++, sequence.length - 1)];
      const headers = new Headers();
      if (variant) headers.append("Set-Cookie", `exp_homepage-hero=${variant}; Path=/; HttpOnly`);
      return new Response("<html></html>", { headers });
    });
  }

  it("stops as soon as every variant has been seen", async () => {
    const fetchImpl = fakeSite(["control", "control", "variant-a", "control"]);
    const seen = await probeAssignments({
      baseUrl: "https://example.com",
      experiment: exp,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(seen).toEqual({ control: 2, "variant-a": 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("requests the page as a browser would, marked as a check", async () => {
    const fetchImpl = fakeSite(["control", "variant-a"]);
    await probeAssignments({
      baseUrl: "https://example.com",
      experiment: { ...exp, page: "/pricing" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe("https://example.com/pricing");
    expect(init.headers).toEqual({ Accept: "text/html", "User-Agent": CHECK_USER_AGENT });
  });

  it("gives up after the attempt limit when no cookie is ever set", async () => {
    const fetchImpl = fakeSite([null]);
    const seen = await probeAssignments({
      baseUrl: "https://example.com",
      experiment: exp,
      attempts: 5,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(seen).toEqual({});
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it("ignores another experiment's cookie", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response("", { headers: { "Set-Cookie": "exp_homepage-hero-2=variant-a; Path=/" } }),
    );
    const seen = await probeAssignments({
      baseUrl: "https://example.com",
      experiment: exp,
      attempts: 2,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(seen).toEqual({});
  });
});

describe("formatProbe", () => {
  it("reports live when every variant was assigned", () => {
    const probe = formatProbe(exp, { control: 2, "variant-a": 1 });
    expect(probe.ok).toBe(true);
    expect(probe.text).toContain("LIVE");
    expect(probe.text).toContain("original ×2, variant-a ×1");
  });

  it("reports not live when nobody was assigned", () => {
    const probe = formatProbe(exp, {});
    expect(probe.ok).toBe(false);
    expect(probe.text).toMatch(/^NOT LIVE/);
    expect(probe.text).toContain("no visitor was assigned");
  });

  it("names the variant that never appeared", () => {
    const probe = formatProbe(exp, { control: 40 });
    expect(probe.ok).toBe(false);
    expect(probe.text).toContain("never variant-a");
  });
});
