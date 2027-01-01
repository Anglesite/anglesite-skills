/**
 * Reads the site's settings for the Worker configs in this folder, so the
 * Worker name, the Cloudflare account, and the address are kept in one place:
 * `.site-config`.
 *
 * @module
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** @returns The value of `KEY=value` in `.site-config`, or undefined when it isn't set. */
export function siteConfig(key: string): string | undefined {
  const path = resolve(import.meta.dirname, "../.site-config");
  if (!existsSync(path)) return undefined;
  const match = readFileSync(path, "utf-8").match(new RegExp(`^${key}=(.+)$`, "m"));
  return match?.[1]?.trim() || undefined;
}
