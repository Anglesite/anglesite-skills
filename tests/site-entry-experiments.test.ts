/**
 * A/B experiment routing in `template/worker/site-entry.js`:
 *
 *   - variant assignment, stickiness, and the variant page the Worker serves
 *   - one impression per assignment, written to Analytics Engine
 *   - the conversion beacon at POST /ab/event
 *   - variant pages are never reachable under their own /ab/ URL
 *   - nothing changes for a site without the EXPERIMENTS binding
 *
 * Also pins the two template settings the routing depends on.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import worker from "../template/worker/site-entry.js";
import { resolveVariantPath } from "../template/scripts/experiments.js";
import { stripJsonc, CHECK_USER_AGENT, RUN_WORKER_FIRST } from "../template/scripts/ab-cli.js";

const experiment = {
  id: "homepage-hero",
  page: "/",
  variants: ["control", "variant-a"],
  weights: [0.5, 0.5],
  metric: "contact-form-submit",
  active: true,
};

const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() };

function makeEnv(experiments: unknown = [experiment], overrides: Record<string, unknown> = {}) {
  return {
    // Echo the path so a test can tell which asset the Worker asked for.
    ASSETS: {
      fetch: vi.fn(async (request: Request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/ab/.not-found") return new Response("site 404", { status: 404 });
        return new Response(`asset:${pathname}`, { headers: { "content-type": "text/html" } });
      }),
    },
    EXPERIMENTS: {
      get: vi.fn(async () =>
        typeof experiments === "string" ? experiments : JSON.stringify(experiments),
      ),
    },
    ANALYTICS: { writeDataPoint: vi.fn() },
    ...overrides,
  } as any;
}

function page(path = "/", headers: Record<string, string> = {}) {
  return new Request(`https://example.com${path}`, {
    headers: { Accept: "text/html", ...headers },
  });
}

/** Force `assignVariant` to pick the first (0) or second (0.99) variant. */
function roll(value: number) {
  vi.spyOn(Math, "random").mockReturnValue(value);
}

afterEach(() => vi.restoreAllMocks());

describe("variant assignment", () => {
  it("serves the control page and assigns the cookie", async () => {
    roll(0);
    const env = makeEnv();
    const res = await worker.fetch(page(), env, ctx);
    expect(await res.text()).toBe("asset:/");
    expect(res.headers.get("Set-Cookie")).toBe(
      "exp_homepage-hero=control; Path=/; Max-Age=2592000; SameSite=Lax; HttpOnly; Secure",
    );
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("serves the built variant page under the control's URL", async () => {
    roll(0.99);
    const env = makeEnv();
    const res = await worker.fetch(page(), env, ctx);
    expect(await res.text()).toBe(`asset:${resolveVariantPath("homepage-hero", "variant-a")}`);
    expect(res.headers.get("Set-Cookie")).toContain("exp_homepage-hero=variant-a");
  });

  it("shows different visitors different versions", async () => {
    const env = makeEnv();
    const bodies = new Set<string>();
    for (const value of [0.1, 0.9, 0.3, 0.7]) {
      roll(value);
      bodies.add(await (await worker.fetch(page(), env, ctx)).text());
    }
    expect(bodies).toEqual(new Set(["asset:/", "asset:/ab/homepage-hero/variant-a/"]));
  });

  it("keeps a returning visitor on their version without re-assigning", async () => {
    roll(0);
    const env = makeEnv();
    const res = await worker.fetch(
      page("/", { Cookie: "theme=dark; exp_homepage-hero=variant-a" }),
      env,
      ctx,
    );
    expect(await res.text()).toBe("asset:/ab/homepage-hero/variant-a/");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(env.ANALYTICS.writeDataPoint).not.toHaveBeenCalled();
  });

  it("re-assigns a visitor whose cookie names a variant that no longer exists", async () => {
    roll(0);
    const env = makeEnv();
    const res = await worker.fetch(page("/", { Cookie: "exp_homepage-hero=variant-z" }), env, ctx);
    expect(await res.text()).toBe("asset:/");
    expect(res.headers.get("Set-Cookie")).toContain("exp_homepage-hero=control");
  });

  it("matches the page with or without a trailing slash", async () => {
    roll(0.99);
    const env = makeEnv([{ ...experiment, page: "/pricing" }]);
    const res = await worker.fetch(page("/pricing/"), env, ctx);
    expect(await res.text()).toBe("asset:/ab/homepage-hero/variant-a/");
  });

  it("passes a conditional 304 for the variant page through", async () => {
    const env = makeEnv();
    env.ASSETS.fetch = vi.fn(async () => new Response(null, { status: 304 }));
    const res = await worker.fetch(page("/", { Cookie: "exp_homepage-hero=variant-a" }), env, ctx);
    expect(res.status).toBe(304);
    expect(env.ASSETS.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("impressions", () => {
  it("records one impression per assignment, tagged with experiment and variant", async () => {
    roll(0.99);
    const env = makeEnv();
    await worker.fetch(page(), env, ctx);
    expect(env.ANALYTICS.writeDataPoint).toHaveBeenCalledTimes(1);
    const point = env.ANALYTICS.writeDataPoint.mock.calls[0][0];
    expect(point.indexes).toEqual(["homepage-hero"]);
    expect(point.blobs.slice(0, 2)).toEqual(["variant-a", "impression"]);
    expect(point.doubles).toEqual([1]);
  });

  it("does not count the verify command's probes", async () => {
    roll(0.99);
    const env = makeEnv();
    const res = await worker.fetch(page("/", { "User-Agent": CHECK_USER_AGENT }), env, ctx);
    expect(res.headers.get("Set-Cookie")).toContain("variant-a");
    expect(env.ANALYTICS.writeDataPoint).not.toHaveBeenCalled();
  });

  it("still routes when the ANALYTICS binding is absent or throws", async () => {
    roll(0.99);
    const absent = await worker.fetch(page(), makeEnv([experiment], { ANALYTICS: undefined }), ctx);
    expect(await absent.text()).toBe("asset:/ab/homepage-hero/variant-a/");
    const throwing = makeEnv();
    throwing.ANALYTICS.writeDataPoint.mockImplementation(() => {
      throw new Error("boom");
    });
    expect((await worker.fetch(page(), throwing, ctx)).status).toBe(200);
  });
});

describe("pages that must not be touched", () => {
  it("serves a missing variant page as the control, unassigned and uncounted", async () => {
    roll(0.99);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const env = makeEnv();
    env.ASSETS.fetch = vi.fn(async (request: Request) => {
      const { pathname } = new URL(request.url);
      return pathname.startsWith("/ab/")
        ? new Response("not found", { status: 404 })
        : new Response(`asset:${pathname}`, { headers: { "content-type": "text/html" } });
    });
    const res = await worker.fetch(page(), env, ctx);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("asset:/");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(env.ANALYTICS.writeDataPoint).not.toHaveBeenCalled();
  });

  it.each([
    ["a page with no experiment", () => page("/about")],
    ["a non-HTML request", () => new Request("https://example.com/", { headers: { Accept: "image/png" } })],
    [
      "a POST to the page",
      () => new Request("https://example.com/", { method: "POST", headers: { Accept: "text/html" } }),
    ],
  ])("passes %s straight through", async (_name, makeRequest) => {
    roll(0.99);
    const env = makeEnv();
    const request = makeRequest();
    const res = await worker.fetch(request, env, ctx);
    expect(await res.text()).toBe(`asset:${new URL(request.url).pathname}`);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(env.ANALYTICS.writeDataPoint).not.toHaveBeenCalled();
  });

  it.each([
    ["an inactive experiment", [{ ...experiment, active: false }]],
    ["an empty list", []],
    ["a missing key", null],
    ["malformed JSON", "{not json"],
    ["a non-array value", { "homepage-hero": experiment }],
    ["a definition with mismatched weights", [{ ...experiment, weights: [1] }]],
    ["a definition with an unsafe id", [{ ...experiment, id: "../secret" }]],
  ])("serves the normal page for %s", async (_name, stored) => {
    roll(0.99);
    const env = makeEnv(stored === null ? "" : stored);
    if (stored === null) env.EXPERIMENTS.get = vi.fn(async () => null);
    const res = await worker.fetch(page(), env, ctx);
    expect(await res.text()).toBe("asset:/");
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("keeps serving pages when the KV read fails", async () => {
    const env = makeEnv();
    env.EXPERIMENTS.get = vi.fn(async () => {
      throw new Error("KV unavailable");
    });
    expect(await (await worker.fetch(page(), env, ctx)).text()).toBe("asset:/");
  });

  it("does not read KV or assign anything without the EXPERIMENTS binding", async () => {
    const env = makeEnv([experiment], { EXPERIMENTS: undefined });
    const res = await worker.fetch(page(), env, ctx);
    expect(await res.text()).toBe("asset:/");
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });
});

describe("direct visits to variant pages", () => {
  /** Every asset path the Worker asked for. */
  const requested = (env: any) =>
    env.ASSETS.fetch.mock.calls.map(([request]: [Request]) => new URL(request.url).pathname);

  it.each([
    "/ab/homepage-hero/variant-a/",
    "/ab/homepage-hero/variant-a",
    "/ab/homepage-hero/variant-a/index.html",
    "/ab/",
    "/ab",
    // Spellings the asset layer could resolve to the same file.
    "/%61b/homepage-hero/variant-a/",
    "/%61%62/homepage-hero/variant-a/",
    "/AB/homepage-hero/variant-a/",
    "//ab/homepage-hero/variant-a/",
    "/ab//homepage-hero/variant-a/",
    "/%2Fab/homepage-hero/variant-a/",
    "/%5Cab/homepage-hero/variant-a/",
  ])("answers the site's own 404 for %s and never fetches the variant", async (path) => {
    const env = makeEnv();
    const res = await worker.fetch(page(path), env, ctx);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("site 404");
    expect(requested(env)).toEqual(["/ab/.not-found"]);
  });

  it("blocks them on a site with no experiment bindings (variants may hold gated content)", async () => {
    const env = makeEnv([], { EXPERIMENTS: undefined, ANALYTICS: undefined });
    const res = await worker.fetch(page("/ab/old-test/variant-a/"), env, ctx);
    expect(res.status).toBe(404);
    expect(requested(env)).toEqual(["/ab/.not-found"]);
  });

  it("does not let a malformed escape through", async () => {
    const env = makeEnv();
    const res = await worker.fetch(page("/ab/%E0%A4%A/variant-a/"), env, ctx);
    expect(res.status).toBe(404);
  });

  it("leaves unrelated paths that merely start with /ab alone", async () => {
    const env = makeEnv();
    expect(await (await worker.fetch(page("/about"), env, ctx)).text()).toBe("asset:/about");
    expect(await (await worker.fetch(page("/abc/"), env, ctx)).text()).toBe("asset:/abc/");
    expect(await (await worker.fetch(page("/shop/ab/"), env, ctx)).text()).toBe("asset:/shop/ab/");
  });
});

describe("conversion beacon — POST /ab/event", () => {
  const sameOrigin = { Origin: "https://example.com" };

  function beacon(
    body: string,
    { cookie, method = "POST", headers = sameOrigin }: {
      cookie?: string;
      method?: string;
      headers?: Record<string, string>;
    } = {},
  ) {
    return new Request("https://example.com/ab/event", {
      method,
      headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) },
      body: method === "POST" ? body : undefined,
    });
  }
  const goal = JSON.stringify({ goal: "contact-form-submit" });
  const assigned = "exp_homepage-hero=variant-a";

  it("credits the visitor's own variant", async () => {
    const env = makeEnv();
    const res = await worker.fetch(beacon(goal, { cookie: assigned }), env, ctx);
    expect(res.status).toBe(204);
    expect(env.ANALYTICS.writeDataPoint).toHaveBeenCalledTimes(1);
    const point = env.ANALYTICS.writeDataPoint.mock.calls[0][0];
    expect(point.indexes).toEqual(["homepage-hero"]);
    expect(point.blobs.slice(0, 2)).toEqual(["variant-a", "contact-form-submit"]);
  });

  it("accepts a browser's Sec-Fetch-Site: same-origin", async () => {
    const env = makeEnv();
    await worker.fetch(
      beacon(goal, { cookie: assigned, headers: { "Sec-Fetch-Site": "same-origin" } }),
      env,
      ctx,
    );
    expect(env.ANALYTICS.writeDataPoint).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no Origin or Sec-Fetch-Site header (a script, not a page)", {}],
    ["another site's Origin", { Origin: "https://evil.example" }],
    ["a cross-site fetch", { "Sec-Fetch-Site": "cross-site", Origin: "https://example.com" }],
    ["a same-site (other subdomain) fetch", { "Sec-Fetch-Site": "same-site" }],
  ])("records nothing for %s", async (_name, headers) => {
    const env = makeEnv();
    const res = await worker.fetch(beacon(goal, { cookie: assigned, headers }), env, ctx);
    expect(res.status).toBe(204);
    expect(env.ANALYTICS.writeDataPoint).not.toHaveBeenCalled();
  });

  it("labels repeat reports from one connection identically, whatever the User-Agent", async () => {
    const env = makeEnv();
    for (const agent of ["Firefox", "curl/8", "anything else"]) {
      await worker.fetch(
        beacon(goal, {
          cookie: assigned,
          headers: { ...sameOrigin, "User-Agent": agent, "CF-Connecting-IP": "203.0.113.7" },
        }),
        env,
        ctx,
      );
    }
    const labels = env.ANALYTICS.writeDataPoint.mock.calls.map(([point]: any) => point.blobs[2]);
    expect(new Set(labels).size).toBe(1);
    await worker.fetch(
      beacon(goal, { cookie: assigned, headers: { ...sameOrigin, "CF-Connecting-IP": "203.0.113.8" } }),
      env,
      ctx,
    );
    expect(env.ANALYTICS.writeDataPoint.mock.calls[3][0].blobs[2]).not.toBe(labels[0]);
  });

  it.each([
    ["a visitor who was never assigned", goal, undefined],
    ["a cookie naming an unknown variant", goal, "exp_homepage-hero=variant-z"],
    ["a goal no experiment measures", JSON.stringify({ goal: "newsletter-signup" }), assigned],
    ["a goal that is not a plain name", JSON.stringify({ goal: "x'; DROP" }), assigned],
    ["a body that is not JSON", "goal=contact-form-submit", assigned],
  ])("records nothing for %s, and still answers 204", async (_name, body, cookie) => {
    const env = makeEnv();
    const res = await worker.fetch(beacon(body, { cookie }), env, ctx);
    expect(res.status).toBe(204);
    expect(env.ANALYTICS.writeDataPoint).not.toHaveBeenCalled();
  });

  it("refuses an experiment whose goal is named like the impression event", async () => {
    const env = makeEnv([{ ...experiment, metric: "impression" }]);
    await worker.fetch(beacon(JSON.stringify({ goal: "impression" }), { cookie: assigned }), env, ctx);
    expect(env.ANALYTICS.writeDataPoint).not.toHaveBeenCalled();
    roll(0.99);
    const res = await worker.fetch(page(), env, ctx);
    expect(await res.text()).toBe("asset:/");
  });

  it("records nothing once the experiment is inactive", async () => {
    const env = makeEnv([{ ...experiment, active: false }]);
    await worker.fetch(beacon(goal, { cookie: assigned }), env, ctx);
    expect(env.ANALYTICS.writeDataPoint).not.toHaveBeenCalled();
  });

  it("answers 204 without bindings and 405 for other methods", async () => {
    const bare = makeEnv([], { EXPERIMENTS: undefined, ANALYTICS: undefined });
    expect((await worker.fetch(beacon(goal), bare, ctx)).status).toBe(204);
    const res = await worker.fetch(beacon("", { method: "GET" }), makeEnv(), ctx);
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });
});

describe("template settings the routing depends on", () => {
  const template = (path: string) => readFileSync(resolve(__dirname, "../template", path), "utf-8");

  const runFirst: string[] = JSON.parse(stripJsonc(template("wrangler.jsonc"))).assets
    .run_worker_first;

  it("runs the Worker in front of pages", () => {
    expect(runFirst).toContain("/*");
    expect(runFirst).toEqual(JSON.parse(RUN_WORKER_FIRST));
  });

  it("serves static files without invoking the Worker (free-plan request limit)", () => {
    for (const pattern of ["!/_astro/*", "!/images/*", "!/fonts/*", "!/pagefind/*", "!/*.png", "!/*.jpg", "!/*.css", "!/*.js", "!/*.woff2"]) {
      expect(runFirst).toContain(pattern);
    }
    expect(runFirst.length).toBeLessThanOrEqual(100);
  });

  it("never excludes a path the Worker has to see", () => {
    const excluded = runFirst.filter((pattern) => pattern.startsWith("!")).map((p) => p.slice(1));
    // Each exclusion is a directory of static files or a static file extension.
    for (const pattern of excluded) expect(pattern).toMatch(/^\/(_astro|images|fonts|pagefind)\/\*$|^\/\*\.[a-z0-9]+$/);
    const extensions = excluded.filter((p) => p.startsWith("/*.")).map((p) => p.slice(2));
    for (const blocked of [".html", ".json", ".xml", ".txt"]) expect(extensions).not.toContain(blocked);
  });

  it("ships the experiment bindings commented out, with a placeholder id", () => {
    const source = template("wrangler.jsonc");
    const config = JSON.parse(stripJsonc(source));
    expect(config.kv_namespaces).toBeUndefined();
    expect(config.analytics_engine_datasets).toBeUndefined();
    expect(source).toContain('// "kv_namespaces": [');
    expect(source).toContain('"binding": "EXPERIMENTS", "id": "REPLACE_WITH_EXPERIMENTS_KV_ID"');
    expect(source).toContain('"binding": "ANALYTICS", "dataset": "anglesite_events"');
  });

  it("names a non-KV session driver so the adapter adds no SESSION binding", () => {
    expect(template("astro.config.ts")).toContain(
      "session: { driver: sessionDrivers.lruCache() }",
    );
  });

  it("keeps variant pages out of the sitemap", () => {
    expect(template("astro.config.ts")).toContain('pathname.startsWith("/ab/")');
  });

  it("registers the ai-experiment command", () => {
    const pkg = JSON.parse(template("package.json"));
    expect(pkg.scripts["ai-experiment"]).toBe("tsx scripts/ab-cli.ts");
  });

  it("posts the beacon to the path the Worker listens on", () => {
    expect(template("src/scripts/experiment-goal.ts")).toContain('const ENDPOINT = "/ab/event"');
  });
});

describe("/anglesite:update carries the settings to existing sites", () => {
  const skill = readFileSync(resolve(__dirname, "../skills/update/SKILL.md"), "utf-8");
  const row = (file: string) => skill.split("\n").find((line) => line.startsWith(`| \`${file}\` |`)) ?? "";

  it("merges run_worker_first into wrangler.jsonc without overwriting it", () => {
    expect(row("wrangler.jsonc")).toContain("run_worker_first");
    expect(row("wrangler.jsonc")).toContain("${CLAUDE_PLUGIN_ROOT}/template/wrangler.jsonc");
    expect(row("wrangler.jsonc")).toContain("never overwrite");
  });

  it("merges the session driver into astro.config.ts", () => {
    expect(row("astro.config.ts")).toContain("session: { driver: sessionDrivers.lruCache() }");
  });
});
