/**
 * Prerender every page in `src/pages/` that doesn't declare `prerender`
 * itself, while the build runs in `output: "server"` mode.
 *
 * Why: Astro 7's Cloudflare adapter (14.x) turns an `output: "static"` build
 * into an assets-only deploy. It drops the Worker `main` from the generated
 * deploy config, so `worker/site-entry.js` (membership gate, A/B routing,
 * consent geo, IndieWeb endpoints, the WebAuthn Durable Object) would never
 * be deployed. A `"server"` build keeps the custom Worker; this hook keeps
 * the pages static, matching what Astro 6's `output: "static"` + adapter
 * produced.
 *
 * Scope:
 * - Only routes whose component lives under `src/pages/` are touched. Routes
 *   that Astro, the adapter, or other integrations inject (`/_image`,
 *   `/_server-islands/[name]`, `/_actions/*`, …) keep whatever Astro decided.
 * - A page that exports `prerender` in any form (`export const prerender =
 *   false`, a typed or `let` declaration, an env-driven value, or
 *   `export { prerender }`) is left alone, so Astro's own evaluation wins.
 * - A page whose source can't be read fails the build instead of being
 *   silently prerendered.
 *
 * @module
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import type { AstroIntegration } from "astro";

/** `export const|let|var prerender …` (any type annotation or initializer). */
const DECLARED_EXPORT = /^\s*export\s+(?:const|let|var)\s+prerender\b/m;
/** `export { prerender }` / `export { x as prerender }`, possibly multi-line. */
const LIST_EXPORT = /\bexport\s*\{[^}]*\bprerender\b[^}]*\}/;

/** True when page source declares its own `prerender` export in any form. */
export function hasPrerenderExport(source: string): boolean {
  return DECLARED_EXPORT.test(source) || LIST_EXPORT.test(source);
}

/** True for route components that are the project's own pages. */
export function isProjectPage(component: string): boolean {
  return component.replace(/\\/g, "/").startsWith("src/pages/");
}

export default function prerenderByDefault(): AstroIntegration {
  let root = process.cwd();
  return {
    name: "anglesite:prerender-by-default",
    hooks: {
      "astro:config:setup": ({ config }) => {
        root = fileURLToPath(config.root);
      },
      "astro:route:setup": ({ route }) => {
        if (!isProjectPage(route.component)) return;
        const file = resolve(root, route.component);
        let source: string;
        try {
          source = readFileSync(file, "utf-8");
        } catch (err) {
          throw new Error(
            `anglesite:prerender-by-default could not read ${file} to check its prerender export`,
            { cause: err },
          );
        }
        if (!hasPrerenderExport(source)) route.prerender = true;
      },
    },
  };
}
