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
    ["const prerender = false; export { prerender };"],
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

  it.each([
    ["index.astro", "---\nexport const prerender = false;\n---\n<h1>x</h1>"],
    ["index.astro", "\n---\nconst p = false;\nexport { p as prerender };\n---\n"],
    ["post.mdx", "import X from './x';\nexport const prerender = false;\n\n# Hi"],
    ["post.mdx", "```js\nexample();\n```\n\nexport const prerender = false;"],
    ["index.astro", "---\nconst hr = `\n---\n`;\nexport const prerender = false;\n---\n<p>{hr}</p>"],
    ["post.mdx", "```inline```\n\nexport const prerender = false;"],
    ["index.astro", "---\nconst tick = \"`\";\nexport const prerender = false;\n---\n<p>x</p>"],
    ["index.astro", "---\nconst hr = `\n---\n`;\nconst tick = \"`\";\nexport const prerender = false;\n---\n<p/>"],
    ["index.astro", "---\nconst a = 1;\n/*\n---\n*/\nexport const prerender = false;\n---\n<p/>"],
    ["index.astro", "---\nexport { prerender } from './shared';\n---\n<p/>"],
    ["index.astro", "---\nconst p = false;\nexport { p as \"prerender\" };\n---\n<p/>"],
    ["index.astro", "---\nconst hr = `\n---\n`;\nconst r = /`/;\nexport const prerender = false;\n---\n<p/>"],
    ["index.astro", "---\nconst s = `${\"}\"}\n---\n`;\nexport const prerender = false;\n---\n<p/>"],
    ["index.astro", "---\nexport const { a: prerender } = cfg;\n---\n<p/>"],
    ["index.astro", "---\nexport const [, ...[prerender = false]] = list;\n---\n<p/>"],
    ["index.astro", "---\nconst a = \"é😀\";\nconst x = ;\nexport const prerender = false;\n---\n<p/>"],
  ])("detects a real export in %s: %j", (file, source) => {
    expect(hasPrerenderExport(source, file)).toBe(true);
  });

  it.each([
    ["docs.astro", "---\nconst t = 1;\n---\n<pre><code>\nexport const prerender = false;\n</code></pre>"],
    ["docs.astro", "<p>no frontmatter</p>\n<pre>\nexport { prerender };\n</pre>"],
    ["post.md", "# Opt out\n\n```js\nexport const prerender = false;\n```\n"],
    ["post.mdoc", "```ts\nexport { prerender };\n```"],
    ["page.html", "<pre>\nexport const prerender = false;\n</pre>"],
    ["post.mdx", "# Opt out\n\n```js\nexport const prerender = false;\n```\n"],
    ["post.mdx", "~~~~\nexport { prerender }\n~~~~"],
    ["post.mdx", "Write `export { prerender }` in your page."],
    ["post.mdx", "```js\nexport const prerender = false;\n`````\n"],
    ["post.mdx", "# Unclosed\n\n```js\nexport const prerender = false;\n"],
    ["post.mdx", "````md\n```js\nexport const prerender = false;\n```\n````\n"],
    ["docs.astro", "---\nconst tick = \"`\";\n---\n<pre>\nexport const prerender = false;\n</pre>"],
    ["docs.astro", "---\n// wrap it in `\nconst a = 1;\n---\n<pre>\nexport { prerender };\n</pre>"],
    ["post.mdx", "Do this; export { prerender } in your page."],
    ["docs.astro", "---\nconst tick = \"`\";\n---\n<p>use <code>x`</code></p>\n<pre>\nexport const prerender = false;\n</pre>\n---\n"],
    ["docs.astro", "---\nconst a = '`'; /* ` */\n---\n<p>`</p>\n<pre>\nexport { prerender };\n</pre>\n---\n"],
    ["docs.astro", "---\n// export const prerender = false;\n/* export { prerender } */\n---\n<p/>"],
    ["docs.astro", "---\nconst s = `\nexport const prerender = false;\n`;\n---\n<p/>"],
    ["docs.astro", "---\nexport type { prerender } from './t';\n---\n<p/>"],
    ["docs.astro", "---\nexport { type prerender } from './t';\n---\n<p/>"],
    ["docs.astro", "---\nconst a = 1;\n---\n<div><p></div>\n<pre>\nexport const prerender = false;\n</pre>"],
    ["docs.astro", "---\nconst x = ;\n---\n<pre>\nexport const prerender = false;\n</pre>"],
    ["docs.astro", "---\nconst r = /\\/*/;\n---\n<p>x</p>\n<pre>\nexport const prerender = false;\n</pre>\n<p>*/</p>\n---\n"],
  ])("ignores a code sample in %s: %j", (file, source) => {
    expect(hasPrerenderExport(source, file)).toBe(false);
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
    return { routeSetup, root };
  }

  it("prerenders pages without a prerender export", () => {
    expect(setup().routeSetup("src/pages/index.astro", false)).toBe(true);
  });

  it("leaves pages with their own prerender export to Astro", () => {
    expect(setup().routeSetup("src/pages/api.ts", false)).toBe(false);
  });

  it("prerenders a page whose only prerender export is a code sample", () => {
    const { routeSetup, root } = setup();
    writeFileSync(
      join(root, "src/pages/guide.md"),
      "# Guide\n\n```astro\n---\nexport const prerender = false;\n---\n```\n",
    );
    expect(routeSetup("src/pages/guide.md", false)).toBe(true);
  });

  it("leaves injected routes as Astro set them", () => {
    expect(setup().routeSetup("node_modules/astro/dist/assets/endpoint/generic.js", false)).toBe(false);
  });

  it("fails the build when a project page can't be read", () => {
    expect(() => setup().routeSetup("src/pages/missing.astro", false)).toThrow(/could not read/);
  });
});
