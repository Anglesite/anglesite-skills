/**
 * A/B experiment helper for the experiment skill.
 *
 * Usage:
 *   npm run ai-experiment -- check
 *   npm run ai-experiment -- verify [--url http://localhost:8787]
 *   npm run ai-experiment -- results <id> [--days N]
 *   npm run ai-experiment -- conclude <id> --winner <variant|control|inconclusive> [--notes "text"]
 *   npm run ai-experiment -- cleanup <id>
 *
 * - `check` reports whether the site can run experiments (Worker runs in front
 *   of pages, bindings declared, variant pages present) and validates
 *   `experiments.json`. Reads only local files.
 * - `verify` requests each active experiment's page from the live site (or
 *   `--url`) until every variant has been assigned, proving edge routing works.
 * - `results` reads impressions and conversions from Analytics Engine and
 *   prints a plain-language summary. Reads `CF_API_TOKEN` and `CF_ACCOUNT_ID`
 *   from `.env` itself, so the token never appears in a command.
 * - `conclude` records the outcome in `experiments-history.json` and marks the
 *   experiment inactive in `experiments.json`. Publishing stays with the skill.
 * - `cleanup` deletes a concluded experiment's variant pages
 *   (`src/pages/ab/<id>/`). Refuses while the experiment is still active.
 *
 * Exit codes:
 *   0 — success
 *   1 — a check failed, routing is not live, or Cloudflare returned an error
 *   2 — usage or configuration problem (message on stderr)
 *
 * @module
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { readConfigFromString } from "./config.js";
import {
  validateExperiments,
  variantSourceDir,
  variantSourcePath,
  type ExperimentDefinition,
} from "./experiments.js";
import {
  buildConversionQuery,
  tallyVariantCounts,
  type EventCountRow,
  type VariantCounts,
} from "./ab-analytics.js";
import {
  bayesianABTest,
  formatExperimentResult,
  hasSampleRatioMismatch,
} from "./ab-stats.js";
import { addOutcome, parseHistory, serializeHistory } from "./ab-outcomes.js";

const API_BASE = "https://api.cloudflare.com/client/v4";
/**
 * The template's `assets.run_worker_first`: the Worker sees every page, while
 * build output, images, fonts, the search index, and static file types are
 * served directly (each Worker invocation counts toward the plan's request limit).
 */
export const RUN_WORKER_FIRST = JSON.stringify(["/*", "!/_astro/*", "!/images/*", "!/fonts/*", "!/pagefind/*", "!/*.css", "!/*.js", "!/*.png", "!/*.jpg", "!/*.jpeg", "!/*.gif", "!/*.webp", "!/*.avif", "!/*.svg", "!/*.ico", "!/*.woff", "!/*.woff2"]);
/** Sent by `verify`; the Worker does not count these requests as impressions. */
export const CHECK_USER_AGENT = "anglesite-experiment-check";
/** Below this many visitors per version, any result is only an early read. */
const EARLY_READ_THRESHOLD = 100;
/** Analytics Engine keeps three months of data. */
const MAX_LOOKBACK_DAYS = 90;

// ---------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------

/** One line of the `check` report. */
export interface Check {
  ok: boolean;
  label: string;
  /** What to do about it, when `ok` is false. */
  fix?: string;
}

/** Strip `//` and block comments and trailing commas so JSONC parses as JSON. */
export function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      out += char;
      if (char === "\\") out += text[++i] ?? "";
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
    } else {
      out += char;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** The project files `check` looks at. `undefined` means the file is missing. */
export interface ProjectFiles {
  wrangler?: string;
  astroConfig?: string;
  workerEntry?: string;
  baseLayout?: string;
  experimentsJson?: string;
  /** True when a project-relative path exists. */
  exists: (path: string) => boolean;
}

interface WranglerConfig {
  assets?: { run_worker_first?: unknown };
  kv_namespaces?: { binding?: string; id?: string }[];
  analytics_engine_datasets?: { binding?: string }[];
}

/** Checks on the site itself: can it serve and measure an experiment at all? */
export function checkSetup(files: ProjectFiles): Check[] {
  let config: WranglerConfig | undefined;
  try {
    if (files.wrangler !== undefined) config = JSON.parse(stripJsonc(files.wrangler));
  } catch {
    config = undefined;
  }
  if (!config) {
    return [
      {
        ok: false,
        label: "wrangler.jsonc is readable",
        fix: "wrangler.jsonc is missing or is not valid JSON — restore it before anything else.",
      },
    ];
  }

  const runFirst = config.assets?.run_worker_first;
  const kv = config.kv_namespaces?.find((ns) => ns.binding === "EXPERIMENTS");
  return [
    {
      ok: runFirst === true || (Array.isArray(runFirst) && runFirst.includes("/*")),
      label: "The Worker runs in front of pages (assets.run_worker_first)",
      fix: `Add "run_worker_first": ${RUN_WORKER_FIRST} to the "assets" block in wrangler.jsonc.`,
    },
    {
      ok: !!kv?.id && !kv.id.includes("REPLACE"),
      label: "EXPERIMENTS storage is connected (kv_namespaces)",
      fix: "Create the KV namespace and add the EXPERIMENTS binding with its id to wrangler.jsonc.",
    },
    {
      ok: !!config.analytics_engine_datasets?.some((ds) => ds.binding === "ANALYTICS"),
      label: "ANALYTICS event log is connected (analytics_engine_datasets)",
      fix: 'Add { "binding": "ANALYTICS", "dataset": "anglesite_events" } under "analytics_engine_datasets" in wrangler.jsonc.',
    },
    {
      ok: /\bsession\s*:/.test(files.astroConfig ?? ""),
      label: "astro.config.ts names a session driver (keeps the build from duplicating KV bindings)",
      fix: 'In astro.config.ts, import sessionDrivers from "astro/config" and add `session: { driver: sessionDrivers.lruCache() }`.',
    },
    {
      ok: (files.workerEntry ?? "").includes("/ab/event"),
      label: "worker/site-entry.js has the current experiment routing",
      fix: "Run /anglesite:update to bring worker/site-entry.js up to date.",
    },
    {
      ok: (files.baseLayout ?? "").includes("canonicalPath"),
      label: "Layouts accept canonicalPath (variant pages keep the real page's URL)",
      fix: "Run /anglesite:update to bring src/layouts up to date.",
    },
    {
      ok: files.exists("src/scripts/experiment-goal.ts"),
      label: "Conversion beacon is present (src/scripts/experiment-goal.ts)",
      fix: "Run /anglesite:update to add src/scripts/experiment-goal.ts.",
    },
  ].map(({ ok, label, fix }) => (ok ? { ok, label } : { ok, label, fix }));
}

/** Checks on `experiments.json` and the variant pages it refers to. */
export function checkExperiments(files: ProjectFiles): Check[] {
  if (files.experimentsJson === undefined) {
    return [{ ok: true, label: "No experiments.json yet — nothing is being tested" }];
  }
  let raw: unknown;
  try {
    raw = JSON.parse(files.experimentsJson);
  } catch {
    return [{ ok: false, label: "experiments.json is valid JSON", fix: "Fix the JSON syntax." }];
  }
  const { experiments, errors } = validateExperiments(raw);
  if (errors.length > 0) {
    return errors.map((error) => ({ ok: false, label: error, fix: "Edit experiments.json." }));
  }
  const active = experiments.filter((exp) => exp.active);
  if (active.length === 0) {
    return [{ ok: true, label: "experiments.json is valid — no active experiment" }];
  }
  return active.flatMap((exp) =>
    exp.variants.slice(1).map((variant) => {
      const path = variantSourcePath(exp.id, variant);
      return files.exists(path)
        ? { ok: true, label: `"${exp.id}" on ${exp.page}: ${path} exists` }
        : {
            ok: false,
            label: `"${exp.id}" on ${exp.page}: ${path} exists`,
            fix: `Create ${path} — visitors assigned to "${variant}" get the original page until it exists.`,
          };
    }),
  );
}

/** Render checks as `ok`/`MISSING` lines, each failure followed by its fix. */
export function formatChecks(title: string, checks: Check[]): string {
  const lines = checks.flatMap((check) =>
    check.ok
      ? [`  ok       ${check.label}`]
      : [`  MISSING  ${check.label}`, `           -> ${check.fix}`],
  );
  return [title, ...lines].join("\n");
}

// ---------------------------------------------------------------------------
// results
// ---------------------------------------------------------------------------

/** How many days of data to read: since the test started, capped by retention. */
export function lookbackDays(startedAt: string | undefined, now: Date, override?: number): number {
  if (override && override > 0) return Math.min(Math.floor(override), MAX_LOOKBACK_DAYS);
  const started = startedAt ? Date.parse(startedAt) : NaN;
  if (Number.isNaN(started)) return 14;
  const days = Math.ceil((now.getTime() - started) / 86_400_000) + 1;
  return Math.min(Math.max(days, 1), MAX_LOOKBACK_DAYS);
}

/**
 * Run the experiment's query against the Analytics Engine SQL API.
 * @throws Error carrying Cloudflare's message when the request fails.
 */
export async function fetchEventRows(options: {
  accountId: string;
  token: string;
  sql: string;
  fetchImpl?: typeof fetch;
}): Promise<EventCountRow[]> {
  const response = await (options.fetchImpl ?? fetch)(
    `${API_BASE}/accounts/${options.accountId}/analytics_engine/sql`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${options.token}`, "Content-Type": "text/plain" },
      body: options.sql,
    },
  );
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Cloudflare returned HTTP ${response.status}: ${text.trim().slice(0, 500)}`);
  }
  const json = JSON.parse(text) as { data?: EventCountRow[] };
  return json.data ?? [];
}

/** The plain-language report `results` prints, plus the overall verdict. */
export function buildResultsReport(
  exp: ExperimentDefinition,
  counts: VariantCounts[],
  days: number,
): { text: string; verdict: string } {
  const title = exp.name ?? exp.id;
  const rate = (c: VariantCounts) =>
    c.impressions > 0 ? `${((c.conversions / c.impressions) * 100).toFixed(1)}%` : "—";
  const width = Math.max(...counts.map((c) => c.name.length), "original".length);
  const lines = [`${title} — ${exp.page} — last ${days} day${days === 1 ? "" : "s"}`, ""];
  for (const c of counts) {
    const name = (c.name === "control" ? "original" : c.name).padEnd(width);
    lines.push(
      `  ${name}  ${c.impressions} visitors, ${c.conversions} ${exp.metric} (${rate(c)})`,
    );
  }
  lines.push("");

  const [control, ...treatments] = counts;
  if (counts.every((c) => c.impressions === 0)) {
    lines.push(
      "No visitors recorded yet. New data takes a few minutes to appear; if this",
      "persists after real visits, run `npm run ai-experiment -- verify`.",
    );
    return { text: lines.join("\n"), verdict: "no-data" };
  }

  const winners = new Set<string>();
  for (const treatment of treatments) {
    const result = bayesianABTest([control, treatment]);
    winners.add(result.winner);
    // The table above already shows the measured rates; keep the headline and
    // the plain-language sentence, drop the summary's own (smoothed) rate line.
    const summary = formatExperimentResult(`${title}: ${treatment.name}`, result);
    lines.push(...summary.split("\n").slice(0, 2), "");
  }
  const variantWinners = [...winners].filter((w) => w !== "control" && w !== "inconclusive");
  const verdict =
    variantWinners.length === 1
      ? variantWinners[0]
      : variantWinners.length > 1 || winners.has("inconclusive")
        ? "inconclusive"
        : "control";

  if (Math.min(...counts.map((c) => c.impressions)) < EARLY_READ_THRESHOLD) {
    lines.push(
      `Early read: fewer than ${EARLY_READ_THRESHOLD} visitors have seen at least one version, so expect this to move.`,
    );
  }
  if (
    hasSampleRatioMismatch(
      counts.map((c) => c.impressions),
      exp.weights,
    )
  ) {
    lines.push(
      "Warning: the traffic split does not match the configured weights. Something",
      "technical may be skewing the test — do not act on this result until it is explained.",
    );
  }
  lines.push(`Verdict: ${verdict}`);
  return { text: lines.join("\n"), verdict };
}

// ---------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------

/**
 * Request an experiment's page as a new visitor until every variant has been
 * assigned (or `attempts` runs out) and count the assignments seen.
 * @returns Assignment counts by variant name; empty when no cookie was ever set.
 */
export async function probeAssignments(options: {
  baseUrl: string;
  experiment: ExperimentDefinition;
  attempts?: number;
  fetchImpl?: typeof fetch;
}): Promise<Record<string, number>> {
  const { experiment } = options;
  const seen: Record<string, number> = {};
  const cookie = new RegExp(`(?:^|,\\s*)exp_${experiment.id}=([a-z0-9-]+)`);
  for (let i = 0; i < (options.attempts ?? 40); i++) {
    const response = await (options.fetchImpl ?? fetch)(
      new URL(experiment.page, options.baseUrl),
      { headers: { Accept: "text/html", "User-Agent": CHECK_USER_AGENT }, redirect: "manual" },
    );
    await response.arrayBuffer();
    const assigned = (response.headers.get("set-cookie") ?? "").match(cookie)?.[1];
    if (assigned) seen[assigned] = (seen[assigned] ?? 0) + 1;
    if (experiment.variants.every((variant) => seen[variant])) break;
  }
  return seen;
}

/** One line per experiment: live, partly live, or not live — and why. */
export function formatProbe(
  experiment: ExperimentDefinition,
  seen: Record<string, number>,
): { ok: boolean; text: string } {
  const tally = Object.entries(seen)
    .map(([variant, count]) => `${variant === "control" ? "original" : variant} ×${count}`)
    .join(", ");
  const missing = experiment.variants.filter((variant) => !seen[variant]);
  if (missing.length === 0) {
    return { ok: true, text: `LIVE      "${experiment.id}" on ${experiment.page} — saw ${tally}` };
  }
  if (tally === "") {
    return {
      ok: false,
      text: `NOT LIVE  "${experiment.id}" on ${experiment.page} — no visitor was assigned a version. Check that the site was deployed after the bindings were added and that experiments.json was published.`,
    };
  }
  return {
    ok: false,
    text: `NOT LIVE  "${experiment.id}" on ${experiment.page} — saw ${tally}, but never ${missing.join(", ")}. Its page may be missing from the deployed build.`,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage:
  npm run ai-experiment -- check
  npm run ai-experiment -- verify [--url http://localhost:8787]
  npm run ai-experiment -- results <id> [--days N]
  npm run ai-experiment -- conclude <id> --winner <variant|control|inconclusive> [--notes "text"]
  npm run ai-experiment -- cleanup <id>`;

/** A parsed `ai-experiment` invocation. */
export interface CliArgs {
  command: "check" | "verify" | "results" | "conclude" | "cleanup";
  id?: string;
  flags: Record<string, string>;
}

/**
 * Parse CLI arguments.
 * @throws Error with the usage text when the arguments are invalid.
 */
export function parseArgs(argv: string[]): CliArgs {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const name = argv[i].slice(2);
      const value = argv[++i];
      if (value === undefined) throw new Error(USAGE);
      flags[name] = value;
    } else {
      positional.push(argv[i]);
    }
  }
  const [command, id] = positional;
  const allowed: Record<string, string[]> = {
    check: [],
    verify: ["url"],
    results: ["days"],
    conclude: ["winner", "notes"],
    cleanup: [],
  };
  const needsId = command === "results" || command === "conclude" || command === "cleanup";
  if (
    !(command in allowed) ||
    positional.length !== (needsId ? 2 : 1) ||
    Object.keys(flags).some((flag) => !allowed[command].includes(flag)) ||
    (command === "conclude" && !flags.winner)
  ) {
    throw new Error(USAGE);
  }
  return { command: command as CliArgs["command"], id, flags };
}

/**
 * The Cloudflare account id: `CF_ACCOUNT_ID` from `.env` (saved by the stats
 * skill), else `CLOUDFLARE_ACCOUNT_ID` from `.site-config` (saved by the
 * deploy skill, so every deployed site has it).
 */
export function resolveAccountId(env: string, siteConfig: string): string | undefined {
  return (
    readConfigFromString(env, "CF_ACCOUNT_ID") ??
    readConfigFromString(siteConfig, "CLOUDFLARE_ACCOUNT_ID") ??
    readConfigFromString(siteConfig, "CF_ACCOUNT_ID")
  );
}

function read(path: string): string | undefined {
  const full = resolve(process.cwd(), path);
  return existsSync(full) ? readFileSync(full, "utf-8") : undefined;
}

function loadProjectFiles(): ProjectFiles {
  return {
    wrangler: read("wrangler.jsonc"),
    astroConfig: read("astro.config.ts"),
    workerEntry: read("worker/site-entry.js"),
    baseLayout: read("src/layouts/BaseLayout.astro"),
    experimentsJson: read("experiments.json"),
    exists: (path) => existsSync(resolve(process.cwd(), path)),
  };
}

/** @throws Error when experiments.json is missing or invalid. */
function loadExperiments(): ExperimentDefinition[] {
  const content = read("experiments.json");
  if (content === undefined) throw new Error("experiments.json does not exist in this project");
  const { experiments, errors } = validateExperiments(JSON.parse(content));
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return experiments;
}

function findExperiment(experiments: ExperimentDefinition[], id: string): ExperimentDefinition {
  const exp = experiments.find((entry) => entry.id === id);
  if (!exp) {
    const known = experiments.map((entry) => entry.id).join(", ") || "none";
    throw new Error(`No experiment "${id}" in experiments.json (found: ${known})`);
  }
  return exp;
}

async function readCounts(exp: ExperimentDefinition, days: number): Promise<VariantCounts[]> {
  const env = read(".env") ?? "";
  const token = readConfigFromString(env, "CF_API_TOKEN");
  const accountId = resolveAccountId(env, read(".site-config") ?? "");
  if (!token || !accountId) {
    throw new Error(
      token
        ? "CF_ACCOUNT_ID is not set in .env (and .site-config has no CLOUDFLARE_ACCOUNT_ID) — run `npm run ai-cf -- GET /accounts --save CF_ACCOUNT_ID=result.0.id`."
        : "CF_API_TOKEN is not set in .env — results need a Cloudflare API token with Account → Analytics Engine → Read.",
    );
  }
  const rows = await fetchEventRows({ accountId, token, sql: buildConversionQuery(exp.id, days) });
  return tallyVariantCounts(rows, exp.variants, exp.metric);
}

async function main(): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }

  if (args.command === "check") {
    const files = loadProjectFiles();
    const setup = checkSetup(files);
    const experiments = checkExperiments(files);
    console.log(formatChecks("Site setup", setup));
    console.log(formatChecks("\nExperiments", experiments));
    const ready = [...setup, ...experiments].every((check) => check.ok);
    console.log(ready ? "\nReady." : "\nNot ready — fix the MISSING items above.");
    return ready ? 0 : 1;
  }

  let experiments: ExperimentDefinition[];
  try {
    experiments = loadExperiments();
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }

  if (args.command === "verify") {
    const domain = readConfigFromString(read(".site-config") ?? "", "SITE_DOMAIN");
    const baseUrl = args.flags.url ?? (domain ? `https://${domain}` : undefined);
    if (!baseUrl) {
      console.error("SITE_DOMAIN is not set in .site-config — pass --url <site address>.");
      return 2;
    }
    const active = experiments.filter((exp) => exp.active);
    if (active.length === 0) {
      console.log("No active experiment in experiments.json.");
      return 0;
    }
    let allLive = true;
    for (const experiment of active) {
      try {
        const probe = formatProbe(experiment, await probeAssignments({ baseUrl, experiment }));
        console.log(probe.text);
        allLive &&= probe.ok;
      } catch (error) {
        console.log(`NOT LIVE  "${experiment.id}" — could not reach ${baseUrl}: ${(error as Error).message}`);
        allLive = false;
      }
    }
    return allLive ? 0 : 1;
  }

  let exp: ExperimentDefinition;
  try {
    exp = findExperiment(experiments, args.id ?? "");
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }

  if (args.command === "cleanup") {
    if (exp.active) {
      console.error(
        `"${exp.id}" is still active — run \`conclude\` first so visitors stop being sent to its variant pages.`,
      );
      return 2;
    }
    const dir = variantSourceDir(exp.id);
    const existed = existsSync(resolve(process.cwd(), dir));
    rmSync(resolve(process.cwd(), dir), { recursive: true, force: true });
    console.log(existed ? `Deleted ${dir}/.` : `Nothing to delete — ${dir}/ does not exist.`);
    return 0;
  }

  const days = lookbackDays(exp.startedAt, new Date(), Number(args.flags.days));

  if (args.command === "results") {
    try {
      console.log(buildResultsReport(exp, await readCounts(exp, days), days).text);
      return 0;
    } catch (error) {
      console.error((error as Error).message);
      return (error as Error).message.startsWith("CF_") ? 2 : 1;
    }
  }

  // conclude
  const winner = args.flags.winner;
  if (winner !== "inconclusive" && !exp.variants.includes(winner)) {
    console.error(`--winner must be one of: ${[...exp.variants, "inconclusive"].join(", ")}`);
    return 2;
  }
  let results: VariantCounts[] = [];
  try {
    results = await readCounts(exp, days);
  } catch (error) {
    console.error(`Recording without numbers — ${(error as Error).message}`);
  }
  const today = new Date().toISOString().slice(0, 10);
  const history = addOutcome(parseHistory(read("experiments-history.json") ?? ""), {
    experimentId: exp.id,
    name: exp.name ?? exp.id,
    page: exp.page,
    metric: exp.metric,
    hypothesis: exp.hypothesis ?? "",
    controlCopy: exp.controlCopy ?? "",
    variantCopy: exp.variantCopy ?? "",
    winner,
    results,
    startedAt: exp.startedAt ?? "",
    concludedAt: today,
    notes: args.flags.notes ?? "",
  });
  writeFileSync(resolve(process.cwd(), "experiments-history.json"), serializeHistory(history));
  const updated = experiments.map((entry) =>
    entry.id === exp.id ? { ...entry, active: false } : entry,
  );
  writeFileSync(resolve(process.cwd(), "experiments.json"), `${JSON.stringify(updated, null, 2)}\n`);
  console.log(
    `Recorded "${exp.id}" (winner: ${winner}) in experiments-history.json and set it inactive in experiments.json.`,
  );
  console.log("Next: publish experiments.json so the live site stops the test.");
  return 0;
}

if (process.argv[1]?.endsWith("ab-cli.ts")) {
  process.exit(await main());
}
