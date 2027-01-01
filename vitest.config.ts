import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      // Map template/scripts imports to the actual source
      "./config.js": resolve(import.meta.dirname, "template/scripts/config.ts"),
      "./platform.js": resolve(import.meta.dirname, "template/scripts/platform.ts"),
      // Stub template devDependencies so resolution is consistent whether or
      // not `template/node_modules` is populated. Tests use `vi.mock` to
      // substitute behavior; without these aliases, `template/scripts/*.ts`
      // would resolve the real packages from a nested node_modules and the
      // mock registry (keyed by the test file's resolved path) wouldn't match.
      satori: resolve(import.meta.dirname, "tests/__stubs__/satori.ts"),
      "@resvg/resvg-js": resolve(import.meta.dirname, "tests/__stubs__/resvg.ts"),
      // Astro's virtual modules, for tests that load src/content.config.ts.
      "astro:content": resolve(import.meta.dirname, "tests/__stubs__/astro-content.ts"),
      "astro/loaders": resolve(import.meta.dirname, "tests/__stubs__/astro-loaders.ts"),
      // sharp is now a root dependency (required by server/optimize-images.mjs);
      // tests that need it mocked call vi.mock("sharp") themselves.
      // The @dwk/* IndieWeb packages are unpublished (0.0.0); worker/site-entry.js
      // composes them at module load. Alias to tagged stubs so the dispatch and
      // edge-render tests can import the real worker without the packages present.
      "@dwk/indieauth": resolve(import.meta.dirname, "tests/__stubs__/dwk-indieauth.ts"),
      "@dwk/micropub": resolve(import.meta.dirname, "tests/__stubs__/dwk-micropub.ts"),
      "@dwk/webmention": resolve(import.meta.dirname, "tests/__stubs__/dwk-webmention.ts"),
      "@dwk/webauthn": resolve(import.meta.dirname, "tests/__stubs__/dwk-webauthn.ts"),
    },
  },
  // Use the root tsconfig for every file instead of per-directory discovery,
  // so template/scripts/*.ts don't pick up template/tsconfig.json (which
  // extends astro/tsconfigs/strict and isn't installed at the plugin root).
  tsconfig: resolve(import.meta.dirname, "tsconfig.json"),
  test: {
    include: ["tests/**/*.test.ts", "test/**/*.test.js"],
    environment: "node",
    testTimeout: 10_000,
  },
});
