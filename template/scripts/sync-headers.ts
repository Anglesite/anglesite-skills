/**
 * Sync the Content-Security-Policy in `public/_headers` with the providers
 * configured in `.site-config`.
 *
 * Skills run this after saving a provider key (`ECOMMERCE_PROVIDER`,
 * `BOOKING_PROVIDER`, `COMMENTS_PROVIDER`, `TURNSTILE_SITE_KEY`,
 * `PODCAST_VIDEO`, `TRACKING_*`) so the provider's domains are allowed in
 * production. The file is edited in place: sources already present — Worker
 * URLs in `form-action`, the map embed in `frame-src` — are kept.
 *
 * Usage:
 *   npm run ai-csp                # add missing provider domains
 *   npm run ai-csp -- --prune     # also remove domains of providers no longer configured
 *   npm run ai-csp -- --check     # report only; exit 1 if the file is out of date
 *
 * Exit codes:
 *   0 — file is up to date (or was updated)
 *   1 — `--check` found differences
 *   2 — `public/_headers` is missing or has no Content-Security-Policy line
 *
 * @module
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseProviders, syncHeadersCSP, type CSPChanges } from "./csp.js";

/** One line per directive, e.g. `+ script-src: cdn.polar.sh`. */
export function formatChanges(sign: "+" | "-", changes: CSPChanges): string[] {
  return Object.entries(changes).map(
    ([directive, sources]) => `${sign} ${directive}: ${sources.join(" ")}`,
  );
}

function main(): number {
  const args = process.argv.slice(2);
  const headersPath = resolve(process.cwd(), "public/_headers");
  const configPath = resolve(process.cwd(), ".site-config");

  if (!existsSync(headersPath)) {
    console.error("public/_headers not found");
    return 2;
  }
  const config = existsSync(configPath) ? readFileSync(configPath, "utf-8") : "";
  const headers = readFileSync(headersPath, "utf-8");

  let result;
  try {
    result = syncHeadersCSP(headers, parseProviders(config), { prune: args.includes("--prune") });
  } catch (error) {
    console.error(`public/_headers: ${(error as Error).message}`);
    return 2;
  }

  const lines = [...formatChanges("+", result.added), ...formatChanges("-", result.removed)];
  if (lines.length === 0) {
    console.log("public/_headers CSP is up to date");
    return 0;
  }
  console.log(lines.join("\n"));
  if (args.includes("--check")) {
    console.log("public/_headers CSP is out of date — run `npm run ai-csp`");
    return 1;
  }
  writeFileSync(headersPath, result.content);
  console.log("Updated public/_headers");
  return 0;
}

if (process.argv[1]?.endsWith("sync-headers.ts")) {
  process.exit(main());
}
