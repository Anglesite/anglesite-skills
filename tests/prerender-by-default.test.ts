import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import prerenderByDefault, {
  hasPrerenderExport,
  isProjectPage,
} from "../template/src/integrations/prerender-by-default.ts";

describe("hasPrerenderExport", () => {
  it.each([
    ["export const prerender = false;"],
    ["export const prerender = true;"],
    ["export const prerender: boolean = false;"],
    ["export let prerender = false;"],
    ["export var prerender = false"],
    ["export const prerender = import.meta.env.PRERENDER === 'true';"],
    ["const prerender = false;\nexport { prerender };"],
    ["const p = false;\nexport { p as prerender };"],
    ["export {\n  foo,\n  prerender,\n};"],
    ["---\n  export const prerender = false;\n---\n<h1>x</h1>"],
  ])("detects %j", (source) => {
    expect(hasPrerenderExport(source)).toBe(true);
  });

  it.each([
    ["---\nconst title = 'x';\n---\n<h1>{title}</h1>"],
    ["export const prerenderMode = false;"],
    ["const prerender = false;"],
    ["export { prerenderMode };"],
  ])("ignores %j", (source) => {
    expect(hasPrerenderExport(source)).toBe(false);
  });
});

describe("isProjectPage", () => {
  it("accepts project pages", () => {
    expect(isProjectPage("src/pages/index.astro")).toBe(true);
    expect(isProjectPage("src/pages\\blog\\[slug].astro")).toBe(true);
  });

  it("rejects injected routes", () => {
    expect(isProjectPage("node_modules/astro/dist/assets/endpoint/generic.js")).toBe(false);
    expect(isProjectPage("astro:server-islands")).toBe(false);
    expect(isProjectPage("node_modules/@keystatic/astro/internal/keystatic-astro-page.astro")).toBe(false);
  });
});

describe("prerenderByDefault integration", () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), "prerender-default-"));
    mkdirSync(join(root, "src/pages"), { recursive: true });
    writeFileSync(join(root, "src/pages/index.astro"), "---\n---\n<h1>Home</h1>");
    writeFileSync(
      join(root, "src/pages/api.ts"),
      "export const prerender: boolean = false;\nexport const GET = () => new Response('ok');",
    );
    const integration = prerenderByDefault();
    const hooks = integration.hooks as Record<string, (arg: unknown) => void>;
    hooks["astro:config:setup"]({ config: { root: pathToFileURL(root + "/") } });
    const routeSetup = (component: string, prerender?: boolean) => {
      const route = { component, prerender };
      hooks["astro:route:setup"]({ route });
      return route.prerender;
    };
    return { routeSetup };
  }

  it("prerenders pages without a prerender export", () => {
    expect(setup().routeSetup("src/pages/index.astro", false)).toBe(true);
  });

  it("leaves pages with their own prerender export to Astro", () => {
    expect(setup().routeSetup("src/pages/api.ts", false)).toBe(false);
  });

  it("leaves injected routes as Astro set them", () => {
    expect(setup().routeSetup("node_modules/astro/dist/assets/endpoint/generic.js", false)).toBe(false);
  });

  it("fails the build when a project page can't be read", () => {
    expect(() => setup().routeSetup("src/pages/missing.astro", false)).toThrow(/could not read/);
  });
});
