/**
 * Build, publish, and manage one of the site's Cloudflare Workers.
 *
 * Each Worker has a folder in `worker/` with its `cloudflare.config.ts`:
 * `site` is the website itself, the others are the helpers that skills add
 * (contact, forms, subscribe, membership, ecommerce, review).
 *
 * Usage:
 *   npm run deploy                                    publish the site (builds and scans first)
 *   npm run ai-preview                                put a review copy of the site online
 *   npm run ai-worker -- deploy <worker> [--dry-run]  publish a helper Worker
 *   npm run ai-worker -- serve <worker>               run it on this computer
 *   npm run ai-worker -- secrets <worker> [<file>]    save secrets from a JSON file, then list the names
 *   npm run ai-worker -- sql <worker> <binding> <file.sql>   run a file of SQL in a D1 database
 *   npm run ai-worker -- cf <worker> <command...>     run a `cf` command for that Worker
 *
 * `cf` has no option that names a config file: it reads the one in the current
 * folder. This script builds the Worker with the project's own Vite and then
 * runs `cf` in the Worker's folder, with no shell in between, so it works the
 * same on macOS, Linux, and Windows.
 *
 * @module
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readConfig } from "./config.js";
import { runScan } from "./pre-deploy-check.js";

const USAGE = `Usage:
  npm run ai-worker -- deploy <worker> [--dry-run]
  npm run ai-worker -- preview <worker> [--dry-run]
  npm run ai-worker -- serve <worker>
  npm run ai-worker -- secrets <worker> [<file.json>]
  npm run ai-worker -- sql <worker> <binding> <file.sql> [--local]
  npm run ai-worker -- cf <worker> <command...>`;

/** The name in the address of the review copy. Each new one replaces the last. */
const PREVIEW_NAME = "review";
/** `npm run preview` has always been at this port. */
const LOCAL_PORT = "8787";

/** A binding in `cloudflare.config.ts`, as `cf/config` describes it. */
export interface Binding {
  type: string;
  id?: string;
  name?: string;
}

/** The parts of a loaded `cloudflare.config.ts` that the scripts read. */
export interface WorkerConfig {
  accountId?: string;
  worker: {
    name: string;
    assets?: { runWorkerFirst?: boolean | string[] };
    env?: Record<string, Binding>;
  };
}

/** Folder names in `worker/` that hold a Worker. */
export function listWorkers(siteDir = process.cwd()): string[] {
  const dir = resolve(siteDir, "worker");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "cloudflare.config.ts")))
    .map((entry) => entry.name)
    .sort();
}

/** Load a Worker's `cloudflare.config.ts` as it is for a normal publish. */
export async function loadWorkerConfig(name: string, siteDir = process.cwd()): Promise<WorkerConfig> {
  const file = resolve(siteDir, "worker", name, "cloudflare.config.ts");
  const { default: config } = await import(pathToFileURL(file).href);
  return typeof config === "function"
    ? await config({ isPreview: false, mode: "production" })
    : await config;
}

/** Why this Worker can't be published yet, in words for the person or skill that runs it. */
export function findDeployProblem(
  worker: string,
  config: WorkerConfig,
  projectName: string | undefined,
): string | undefined {
  if (worker === "site" && !projectName) {
    return "CF_PROJECT_NAME is not set in .site-config. Without it the site would be published under the template's own name.";
  }
  const unfinished = Object.entries(config.worker.env ?? {})
    .filter(([, binding]) => Object.values(binding).some((v) => typeof v === "string" && v.startsWith("REPLACE_WITH_")))
    .map(([name]) => name);
  if (unfinished.length > 0) {
    return `${unfinished.join(", ")} in worker/${worker}/cloudflare.config.ts still has a placeholder id. Create the resource and fill in its id first.`;
  }
  return undefined;
}

/** The request body that saves `values` as secrets in one step. */
export function buildSecretsBody(values: unknown): string {
  const entries = values && typeof values === "object" && !Array.isArray(values) ? Object.entries(values) : [];
  if (entries.length === 0) throw new Error("The secrets file has no secrets in it.");
  const wrong = entries.filter(([, value]) => typeof value !== "string" || value === "").map(([name]) => name);
  if (wrong.length > 0) throw new Error(`These secrets have no text value: ${wrong.join(", ")}.`);
  return JSON.stringify({
    secrets: Object.fromEntries(entries.map(([name, text]) => [name, { name, type: "secret_text", text }])),
  });
}

/**
 * `cf` runs in the Worker's folder, but the person who types the command is in
 * the site folder: make the path after `--file` mean what it says there.
 */
export function resolveFileArgs(args: string[], siteDir = process.cwd()): string[] {
  return args.map((arg, i) => {
    if (args[i - 1] === "--file") return resolve(siteDir, arg);
    if (arg.startsWith("--file=")) return `--file=${resolve(siteDir, arg.slice("--file=".length))}`;
    return arg;
  });
}

/** The message in what `cf` printed when a command failed. */
export function parseCfError(stderr: string): string {
  for (const line of stderr.split("\n")) {
    if (!line.startsWith('{"error"')) continue;
    try {
      const { message } = (JSON.parse(line) as { error: { message?: string } }).error;
      if (message) return message;
    } catch {
      // Not the JSON line after all.
    }
  }
  return stderr.trim();
}

interface D1Result {
  results?: Record<string, unknown>[] | { columns?: string[]; rows?: unknown[][] };
}

/**
 * Rows of the first statement, as objects. Cloudflare answers with objects;
 * the database on this computer answers with a list of columns and rows.
 */
export function parseD1Rows<T>(stdout: string): T[] {
  const [first] = JSON.parse(stdout) as D1Result[];
  const results = first?.results ?? [];
  if (Array.isArray(results)) return results as T[];
  const columns = results.columns ?? [];
  return (results.rows ?? []).map(
    (row) => Object.fromEntries(columns.map((column, i) => [column, row[i]])) as T,
  );
}

// ---------------------------------------------------------------------------
// Running the project's own tools
// ---------------------------------------------------------------------------

interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Keep the output for the caller instead of showing it. */
  quiet?: boolean;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a file of an installed package with Node. `npx` needs a shell on
 * Windows, and a shell would read the arguments.
 */
function runTool(file: string, args: string[], { cwd, env, quiet }: RunOptions = {}): Promise<RunResult> {
  const path = resolve(process.cwd(), "node_modules", file);
  if (!existsSync(path)) {
    return Promise.reject(new Error(`${file.split("/")[0]} is not installed — run \`npm install\` first.`));
  }
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [path, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf-8").on("data", (chunk) => (stdout += chunk));
    child.stderr?.setEncoding("utf-8").on("data", (chunk) => (stderr += chunk));
    child.on("error", fail);
    child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
  });
}

/** Run `cf` in the Worker's folder, where it finds the Worker's name and account. */
export function runCf(worker: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return runTool("cf/bin/cf", args, { ...options, cwd: resolve(process.cwd(), "worker", worker) });
}

/**
 * Run SQL in the D1 database that `binding` names in the Worker's config.
 * @param local - Use the database of `npm run preview` instead of the live one.
 * @throws Error with Cloudflare's own message when the query fails.
 */
export async function queryD1<T>(worker: string, binding: string, sql: string, local = false): Promise<T[]> {
  const { env = {} } = (await loadWorkerConfig(worker)).worker;
  const database = env[binding];
  if (database?.type !== "d1" || !database.id) {
    throw new Error(`${binding} is not set up in worker/${worker}/cloudflare.config.ts.`);
  }
  // `=` and not a space: SQL can start with a `--` comment.
  const args = ["d1", local ? "raw" : "query", database.id, `--sql=${sql}`];
  const { code, stdout, stderr } = await runCf(worker, local ? [...args, "--local"] : args, { quiet: true });
  if (code !== 0) throw new Error(parseCfError(stderr) || stdout.trim());
  return parseD1Rows<T>(stdout);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function build(worker: string, env: Record<string, string> = {}): Promise<number> {
  return (await runTool("vite/bin/vite.js", ["build", join("worker", worker)], { env })).code;
}

/** Publish the Worker, or a review copy of it that visitors don't see. */
async function publish(worker: string, preview: boolean, dryRun: boolean): Promise<number> {
  const problem = findDeployProblem(worker, await loadWorkerConfig(worker), readConfig("CF_PROJECT_NAME"));
  if (problem) throw new Error(problem);
  if (worker === "site") {
    // `npm run deploy` has scanned dist/ and printed the report. Scan again
    // here so that no other way to this line publishes files nobody scanned.
    const { ok, failures } = runScan({ siteDir: process.cwd() });
    if (!ok) {
      const list = failures.map((f) => `  - ${f.file ? `${f.file}: ` : ""}${f.detail}`).join("\n");
      throw new Error(`The security scan stopped this publish:\n${list}`);
    }
  }
  const built = await build(worker, preview ? { CLOUDFLARE_PREVIEW_BUILD: "1" } : {});
  if (built !== 0) return built;
  const args = preview
    ? ["previews", "deploy", "--prebuilt", "--preview-name", PREVIEW_NAME]
    : // Skills create each resource and fill in its id, so publishing creates
      // none. `--force`: publish also after a change in the dashboard, such as
      // a new web address, where `cf` would otherwise stop and ask.
      ["deploy", "--prebuilt", "--no-provision", "--force"];
  return (await runCf(worker, dryRun ? [...args, "--dry-run"] : args)).code;
}

async function saveSecrets(worker: string, file: string): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "anglesite-secrets-"));
  const body = join(folder, "body.json");
  try {
    writeFileSync(body, buildSecretsBody(JSON.parse(readFileSync(file, "utf-8"))), { mode: 0o600 });
    const { code, stdout, stderr } = await runCf(worker, ["workers", "secrets", "bulk-edit", "--file", body], {
      quiet: true,
    });
    if (code !== 0) throw new Error(parseCfError(stderr) || stdout.trim());
  } finally {
    rmSync(folder, { recursive: true, force: true });
    // The values don't stay on disk, also when saving them failed.
    writeFileSync(file, "{}\n");
  }
}

export type CliArgs =
  | { command: "deploy" | "preview"; worker: string; dryRun: boolean }
  | { command: "serve"; worker: string }
  | { command: "secrets"; worker: string; file?: string }
  | { command: "sql"; worker: string; binding: string; file: string; local: boolean }
  | { command: "cf"; worker: string; args: string[] };

/**
 * Parse CLI arguments.
 * @throws Error with the usage text when the arguments are invalid.
 */
export function parseArgs(argv: string[], workers: string[]): CliArgs {
  const [command, worker, ...rest] = argv;
  if (command && worker && !workers.includes(worker)) {
    throw new Error(`There is no Worker "${worker}" in worker/. This site has: ${workers.join(", ") || "none"}.`);
  }
  if (worker) {
    if (command === "deploy" || command === "preview") {
      const dryRun = rest.includes("--dry-run");
      if (rest.length === (dryRun ? 1 : 0)) return { command, worker, dryRun };
    }
    if (command === "serve" && rest.length === 0) return { command, worker };
    if (command === "secrets" && rest.length <= 1 && !rest[0]?.startsWith("-")) {
      return { command, worker, file: rest[0] };
    }
    if (command === "sql") {
      const local = rest.includes("--local");
      const [binding, file, ...extra] = rest.filter((arg) => arg !== "--local");
      if (binding && file && extra.length === 0) return { command, worker, binding, file, local };
    }
    if (command === "cf" && rest.length > 0) return { command, worker, args: rest };
  }
  throw new Error(USAGE);
}

async function main(): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2), listWorkers());
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  try {
    switch (args.command) {
      case "deploy":
      case "preview":
        return await publish(args.worker, args.command === "preview", args.dryRun);
      case "serve": {
        const built = await build(args.worker);
        if (built !== 0) return built;
        const options = ["--port", LOCAL_PORT, "--strictPort"];
        return (await runTool("vite/bin/vite.js", ["preview", join("worker", args.worker), ...options])).code;
      }
      case "secrets":
        if (args.file) await saveSecrets(args.worker, args.file);
        return (await runCf(args.worker, ["workers", "secrets", "list"])).code;
      case "sql":
        await queryD1(args.worker, args.binding, readFileSync(args.file, "utf-8"), args.local);
        console.log(`Ran ${args.file} in ${args.binding}${args.local ? " on this computer" : ""}.`);
        return 0;
      case "cf":
        return (await runCf(args.worker, resolveFileArgs(args.args))).code;
    }
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }
}

if (basename(process.argv[1] ?? "") === "worker.ts") {
  process.exit(await main());
}
