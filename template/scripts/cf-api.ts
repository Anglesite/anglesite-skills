/**
 * Cloudflare API helper for the domain, email, and stats skills.
 *
 * Reads `CF_API_TOKEN` from `.env` itself, so the token never appears in a
 * shell command or in the agent's context, and each call is a single
 * self-contained command (no shell variables, `grep`, `cut`, or `jq`).
 *
 * Usage:
 *   npm run ai-cf -- <METHOD> <path> [body] [--save KEY=dot.path]
 *   npm run ai-cf -- status
 *
 * - `status` reports which Cloudflare keys are set in `.env`, without values.
 * - `[body]` is sent as JSON when it parses as JSON, otherwise as plain text
 *   (the Analytics Engine SQL API takes raw SQL).
 * - `<path>` is relative to `https://api.cloudflare.com/client/v4`.
 * - `{KEY}` placeholders in the path and body are filled from `.env`, then
 *   `.site-config` (e.g. `{CF_ZONE_ID}`, `{CF_ACCOUNT_ID}`, `{SITE_DOMAIN}`).
 * - `--save KEY=dot.path` writes one value from the response into `.env`
 *   (e.g. `--save CF_ZONE_ID=result.0.id`).
 *
 * Exit codes:
 *   0 — request succeeded; the response is printed
 *   1 — Cloudflare returned an error (the response is printed)
 *   2 — usage or configuration problem (message on stderr)
 *
 * @module
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { readConfigFromString } from "./config.js";

const API_BASE = "https://api.cloudflare.com/client/v4";
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const STATUS_KEYS = ["CF_API_TOKEN", "CF_ACCOUNT_ID", "CF_ZONE_ID"];

/** A parsed `ai-cf` invocation. */
export interface CfArgs {
  method: string;
  path: string;
  body?: string;
  save?: { key: string; path: string };
}

/**
 * Parse CLI arguments.
 * @throws Error with a usage message when the arguments are invalid.
 */
export function parseArgs(argv: string[]): CfArgs {
  const positional: string[] = [];
  let save: CfArgs["save"];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--save") {
      const spec = argv[++i] ?? "";
      const eq = spec.indexOf("=");
      const key = spec.slice(0, eq);
      const path = spec.slice(eq + 1);
      if (eq < 1 || !KEY_PATTERN.test(key) || !path) {
        throw new Error("--save expects KEY=dot.path (e.g. CF_ZONE_ID=result.0.id)");
      }
      if (key === "CF_API_TOKEN") throw new Error("--save cannot overwrite CF_API_TOKEN");
      save = { key, path };
    } else {
      positional.push(argv[i]);
    }
  }
  const [rawMethod, path, body] = positional;
  const method = (rawMethod ?? "").toUpperCase();
  if (!METHODS.has(method) || !path?.startsWith("/") || positional.length > 3) {
    throw new Error("Usage: npm run ai-cf -- <METHOD> </path> [body] [--save KEY=dot.path]");
  }
  return { method, path, body, save };
}

/**
 * Replace `{KEY}` placeholders using the first source that defines the key.
 * @throws Error naming the first placeholder no source defines.
 */
export function expandPlaceholders(input: string, sources: string[]): string {
  return input.replace(/\{([A-Z][A-Z0-9_]*)\}/g, (_match, key: string) => {
    if (key === "CF_API_TOKEN") throw new Error("CF_API_TOKEN cannot be used as a placeholder");
    for (const source of sources) {
      const value = readConfigFromString(source, key);
      if (value) return value;
    }
    throw new Error(`${key} is not set in .env or .site-config`);
  });
}

/** Read a dot-separated path (`result.0.id`) out of a parsed JSON value. */
export function pickPath(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, segment) => {
    if (current === null || typeof current !== "object") return undefined;
    return (current as Record<string, unknown>)[segment];
  }, value);
}

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
// C0 controls, DEL, C1 controls, and the Unicode line/paragraph separators —
// anything that could end the line early or smuggle in another `.env` entry.
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * Set `KEY=value` in env-file content, replacing an existing line or appending.
 * @throws Error when `key` is not an env var name or `value` contains a
 *   control character (which could inject extra `.env` lines).
 */
export function upsertEnvLine(content: string, key: string, value: string): string {
  if (!ENV_NAME_PATTERN.test(key)) {
    throw new Error(`${JSON.stringify(key)} is not a valid env var name`);
  }
  if (CONTROL_PATTERN.test(value)) {
    throw new Error(`Refusing to save ${key}: the value contains a control character`);
  }
  const line = `${key}=${value}`;
  const existing = new RegExp(`^${key}=.*$`, "m");
  // Function replacer, so `$&`, `$1`, `$$` in the value are written literally.
  if (existing.test(content)) return content.replace(existing, () => line);
  const separator = content === "" || content.endsWith("\n") ? "" : "\n";
  return `${content}${separator}${line}\n`;
}

/** REST responses carry `success`; GraphQL responses carry `errors`. */
export function isFailure(status: number, json: unknown): boolean {
  if (status < 200 || status >= 300) return true;
  if (json === null || typeof json !== "object") return false;
  const record = json as Record<string, unknown>;
  if (record.success === false) return true;
  return Array.isArray(record.errors) && record.errors.length > 0;
}

/** One `KEY: set|missing` line per known key — never the values. */
export function formatStatus(env: string): string {
  return STATUS_KEYS.map(
    (key) => `${key}: ${readConfigFromString(env, key) ? "set" : "missing"}`,
  ).join("\n");
}

/** True when the request body should be sent as JSON rather than plain text. */
export function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function readIfExists(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf-8") : "";
}

async function main(): Promise<number> {
  const envPath = resolve(process.cwd(), ".env");
  const env = readIfExists(envPath);
  const sources = [env, readIfExists(resolve(process.cwd(), ".site-config"))];

  if (process.argv[2] === "status") {
    console.log(formatStatus(env));
    return 0;
  }

  let args: CfArgs;
  let path: string;
  let body: string | undefined;
  try {
    args = parseArgs(process.argv.slice(2));
    path = expandPlaceholders(args.path, sources);
    body = args.body === undefined ? undefined : expandPlaceholders(args.body, sources);
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }

  const token = readConfigFromString(env, "CF_API_TOKEN");
  if (!token) {
    console.error("CF_API_TOKEN is not set in .env");
    return 2;
  }

  const response = await fetch(`${API_BASE}${path}`, {
    method: args.method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": body !== undefined && !isJson(body) ? "text/plain" : "application/json",
    },
    body,
  });
  const text = await response.text();
  if (!isJson(text)) {
    console.log(text);
    console.error(`Cloudflare returned HTTP ${response.status} with a non-JSON body`);
    return 1;
  }
  const json: unknown = JSON.parse(text);
  console.log(JSON.stringify(json, null, 2));
  if (isFailure(response.status, json)) return 1;

  if (args.save) {
    const value = pickPath(json, args.save.path);
    if (typeof value !== "string" && typeof value !== "number") {
      console.error(`Nothing to save: ${args.save.path} is not in the response`);
      return 1;
    }
    let updated: string;
    try {
      updated = upsertEnvLine(env, args.save.key, String(value));
    } catch (error) {
      console.error((error as Error).message);
      return 2;
    }
    writeFileSync(envPath, updated);
    console.error(`Saved ${args.save.key} to .env`);
  }
  return 0;
}

if (process.argv[1]?.endsWith("cf-api.ts")) {
  process.exit(await main());
}
