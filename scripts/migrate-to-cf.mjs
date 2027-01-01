#!/usr/bin/env node
/**
 * Anglesite — move an existing site from Wrangler to Cloudflare's `cf`.
 *
 * Usage:
 *   node migrate-to-cf.mjs check   [site-directory]
 *   node migrate-to-cf.mjs convert [site-directory] [--by-hand <key>,<key>]
 *   node migrate-to-cf.mjs verify  [site-directory]
 *
 * - `check` says whether the site still uses Wrangler, and what stops the move.
 *   It changes nothing.
 * - `convert` writes each Worker's `cloudflare.config.ts` from the template,
 *   with the names, ids, and settings of the site's own Wrangler files, and
 *   changes package.json, astro.config.ts, and the deploy workflow to match.
 *   It works only on a site whose files are all committed, so git has the way
 *   back. It publishes nothing and never talks to Cloudflare.
 * - `verify`, after `npm install`, loads the new configs and compares them with
 *   the Wrangler files in the last commit.
 *
 * Exit codes: 0 — done, or nothing to do; 1 — something stops the move (each
 * reason is printed); 2 — usage.
 *
 * Needs only Node, because the site's own packages change during the move.
 */

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = join(PLUGIN_ROOT, "template");

/** Each Wrangler file of an Anglesite site, and the folder that takes its place. */
const WORKER_FILES = {
  "wrangler.jsonc": "site",
  "worker/wrangler.toml": "contact",
  "worker/forms-wrangler.toml": "forms",
  "worker/subscribe-wrangler.toml": "subscribe",
  "worker/membership-wrangler.toml": "membership",
  "worker/wrangler-ecommerce.toml": "ecommerce",
  "worker/review-wrangler.toml": "review",
};

/** `ctx.exports`, which the passkey store uses, is on by default from this date. */
const CTX_EXPORTS_DATE = "2025-11-17";

// ---------------------------------------------------------------------------
// Reading Wrangler files
// ---------------------------------------------------------------------------

/** Parse JSON with comments and trailing commas. */
export function parseJsonc(text) {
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
    } else if (char === ",") {
      // A trailing comma has only space and comments before the closing bracket.
      const rest = text.slice(i + 1).replace(/^(\s|\/\/[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)*/, "");
      if (rest[0] !== "}" && rest[0] !== "]") out += char;
    } else {
      out += char;
    }
  }
  return JSON.parse(out);
}

/**
 * Parse the part of TOML that Wrangler files of Anglesite use: tables, arrays of
 * tables, and one-line values.
 * @throws Error that names the first line it can't read, so nothing gets lost.
 */
export function parseToml(text) {
  const root = {};
  let table = root;
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = stripTomlComment(raw).trim();
    if (line === "") return;
    const fail = () => {
      throw new Error(`line ${index + 1} can't be read: ${line}`);
    };
    const header = line.match(/^(\[\[?)\s*([A-Za-z0-9_.-]+)\s*(\]\]?)$/);
    if (header) {
      if (header[1].length !== header[3].length) fail();
      const keys = header[2].split(".");
      const last = keys.pop();
      const parent = keys.reduce((node, key) => {
        node[key] ??= {};
        return Array.isArray(node[key]) ? node[key].at(-1) : node[key];
      }, root);
      if (header[1] === "[[") {
        parent[last] ??= [];
        parent[last].push((table = {}));
      } else {
        table = parent[last] ??= {};
      }
      return;
    }
    const pair = line.match(/^([A-Za-z0-9_-]+|"[^"]+")\s*=\s*(.+)$/);
    if (!pair) fail();
    try {
      table[pair[1].replace(/^"|"$/g, "")] = parseTomlValue(pair[2]);
    } catch {
      fail();
    }
  });
  return root;
}

function stripTomlComment(line) {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    if (quote) {
      if (line[i] === "\\" && quote === '"') i++;
      else if (line[i] === quote) quote = "";
    } else if (line[i] === '"' || line[i] === "'") quote = line[i];
    else if (line[i] === "#") return line.slice(0, i);
  }
  return line;
}

function parseTomlValue(text) {
  const literal = text.match(/^'([^']*)'$/);
  if (literal) return literal[1];
  // What is left reads the same in JSON, once the inline tables do.
  const json = text
    .replace(/,\s*([\]}])/g, "$1")
    .replace(/([{,]\s*)([A-Za-z0-9_-]+)\s*=/g, '$1"$2":')
    .replace(/^(\d[\d_]*)$/, (digits) => digits.replace(/_/g, ""));
  return JSON.parse(json);
}

/** The site's Wrangler files, parsed. `read` gives a file's text, or undefined. */
export function readWranglerFiles(read) {
  const found = [];
  for (const [file, worker] of Object.entries(WORKER_FILES)) {
    const text = read(file);
    if (text === undefined) continue;
    try {
      found.push({ file, worker, raw: file.endsWith(".toml") ? parseToml(text) : parseJsonc(text) });
    } catch (error) {
      throw new Error(`${file}: ${error.message}`);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Wrangler settings → `cloudflare.config.ts` settings
// ---------------------------------------------------------------------------

const filled = (value) => typeof value === "string" && value !== "" && !value.startsWith("REPLACE_WITH_");

/** Copy the keys that have an equal, and hand every other key to `leftover`. */
function pick(entry, names, ignored, leftover) {
  const options = {};
  for (const [key, value] of Object.entries(entry)) {
    if (key in names) {
      if (names[key]) options[names[key]] = value;
    } else if (!ignored.includes(key)) {
      leftover(key);
    }
  }
  return options;
}

/**
 * Turn a parsed Wrangler file into the settings that the new config needs.
 *
 * `leftovers` lists every setting with no equal here. Nothing is dropped
 * silently: the move stops until someone has looked at each one.
 */
export function toSettings(raw, worker) {
  const settings = { env: {}, triggers: [], leftovers: [], notes: [] };
  const left = (path) => settings.leftovers.push(path);
  const skipped = (what) => settings.notes.push(`${what} was never set up, so it stays switched off.`);

  const collect = (key, list, type, names, ignored, idKey) => {
    for (const entry of list ?? []) {
      const { binding, name, ...rest } = entry;
      // An older template called the webmention database by another name.
      const label = (key === "send_email" ? name : binding) === "WEBMENTION_DB" ? "WEBMENTION_INBOX" : key === "send_email" ? name : binding;
      if (idKey && !filled(rest[idKey])) {
        skipped(label);
        continue;
      }
      settings.env[label] = { type, ...pick(rest, names, ignored, (k) => left(`${key}.${label}.${k}`)) };
    }
  };

  for (const [key, value] of Object.entries(raw)) {
    switch (key) {
      case "$schema":
      case "compatibility_date":
      case "name":
        break;
      case "main": {
        const standard = worker === "site" ? /^(worker\/site-entry\.js|dist\/_worker\.js\/index\.js)$/ : /^[\w-]+-worker\.js$/;
        if (!standard.test(value)) left("main");
        break;
      }
      case "account_id":
        settings.accountId = value;
        break;
      case "compatibility_flags":
        settings.compatibilityFlags = value;
        break;
      case "observability":
        settings.observability = pick(value, { enabled: "enabled", head_sampling_rate: "headSamplingRate" }, [], (k) => left(`observability.${k}`));
        break;
      case "assets":
        settings.assets = pick(
          value,
          { run_worker_first: "runWorkerFirst", html_handling: "htmlHandling", not_found_handling: "notFoundHandling" },
          ["binding", "directory"],
          (k) => left(`assets.${k}`),
        );
        break;
      case "vars":
        for (const [name, text] of Object.entries(value)) {
          settings.env[name] = typeof text === "string" ? { type: "text", value: text } : { type: "json", value: text };
        }
        break;
      case "kv_namespaces":
        collect(key, value, "kv", { id: "id" }, ["preview_id"], "id");
        break;
      case "d1_databases":
        collect(key, value, "d1", { database_name: "name", database_id: "id" }, ["preview_database_id", "migrations_dir", "migrations_table"], "database_id");
        break;
      case "r2_buckets":
        collect(key, value, "r2", { bucket_name: "name", jurisdiction: "jurisdiction" }, ["preview_bucket_name"], "bucket_name");
        break;
      case "analytics_engine_datasets":
        collect(key, value, "analyticsEngineDataset", { dataset: "name" }, []);
        break;
      case "send_email":
        collect(key, value, "sendEmail", {
          destination_address: "destinationAddress",
          allowed_destination_addresses: "allowedDestinationAddresses",
          allowed_sender_addresses: "allowedSenderAddresses",
        }, []);
        break;
      case "queues":
        collect("queues.producers", value.producers, "queue", { queue: "name" }, [], "queue");
        for (const consumer of value.consumers ?? []) {
          settings.triggers.push({
            type: "queue",
            ...pick(
              consumer,
              { queue: "name", max_batch_size: "maxBatchSize", max_batch_timeout: "maxBatchTimeout", max_retries: "maxRetries", max_concurrency: "maxConcurrency", dead_letter_queue: "deadLetterQueue", retry_delay: "retryDelay" },
              [],
              (k) => left(`queues.consumers.${k}`),
            ),
          });
        }
        for (const k of Object.keys(value)) if (k !== "producers" && k !== "consumers") left(`queues.${k}`);
        break;
      case "triggers":
        for (const schedule of value.crons ?? []) settings.triggers.push({ type: "scheduled", schedule });
        for (const k of Object.keys(value)) if (k !== "crons") left(`triggers.${k}`);
        break;
      case "durable_objects":
        // The passkey store. The new config exports the class, and the Worker
        // reads its own export, so the binding itself is not needed any more.
        for (const { name, class_name, ...rest } of value.bindings ?? []) {
          if (worker !== "site" || name !== "WEBAUTHN" || class_name !== "WebAuthnObject" || Object.keys(rest).length > 0) {
            left(`durable_objects.${name}`);
          }
        }
        break;
      case "migrations":
        for (const { tag, ...change } of value) {
          if (JSON.stringify(change) !== '{"new_sqlite_classes":["WebAuthnObject"]}') left(`migrations.${tag}`);
        }
        break;
      case "workers_dev":
        settings.workersDev = value;
        break;
      case "preview_urls":
        settings.previewUrls = value;
        break;
      case "route":
      case "routes": {
        const routes = (Array.isArray(value) ? value : [value]).map((route) => (typeof route === "string" ? { pattern: route } : route));
        if (routes.every((route) => route.custom_domain === true)) settings.domains = routes.map((route) => route.pattern);
        else left(key);
        break;
      }
      default:
        left(key);
    }
  }

  // An older template shipped the webmention queue switched on, before anyone
  // had created it. Without its database, webmentions were never set up.
  if (worker === "site" && settings.env.WEBMENTION_QUEUE && !settings.env.WEBMENTION_INBOX) {
    delete settings.env.WEBMENTION_QUEUE;
    settings.triggers = settings.triggers.filter((trigger) => trigger.type !== "queue");
    skipped("WEBMENTION_QUEUE");
  }
  return settings;
}

// ---------------------------------------------------------------------------
// Writing `cloudflare.config.ts` from the template's
// ---------------------------------------------------------------------------

/** A value as TypeScript source, with object keys bare, like the template. */
function toSource(value) {
  if (Array.isArray(value)) return `[${value.map(toSource).join(", ")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).map(([key, v]) => `${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}: ${toSource(v)}`);
    return entries.length ? `{ ${entries.join(", ")} }` : "{}";
  }
  return JSON.stringify(value);
}

function bindingSource({ type, ...options }) {
  return `bindings.${type}(${toSource(type === "text" || type === "json" ? options.value : options)})`;
}

/** Replace `from` once. A template that no longer has it needs this script changed too. */
function replaceOnce(source, from, to) {
  const index = typeof from === "string" ? source.indexOf(from) : source.search(from);
  if (index === -1) throw new Error(`the template's config has no ${from}`);
  return source.replace(from, typeof to === "string" ? () => to : to);
}

/**
 * The new config: the template's file, comments included, with this site's
 * values. Later updates can then compare it with the template line by line.
 */
export function renderConfig(templateSource, settings, { raw, siteUrl }) {
  let source = templateSource;
  const templateName = source.match(/^    name: .*"([^"]+)",$/m)[1];

  if (raw.name && raw.name !== templateName && !/name: siteConfig\(/.test(source)) {
    source = replaceOnce(source, `name: "${templateName}",`, `name: ${JSON.stringify(raw.name)},`);
  }
  let flags = settings.compatibilityFlags;
  if (raw.compatibility_date) {
    source = replaceOnce(source, /compatibilityDate: "[^"]+",/, `compatibilityDate: ${JSON.stringify(raw.compatibility_date)},`);
    if (/exports: \{/.test(source) && raw.compatibility_date < CTX_EXPORTS_DATE && !flags?.includes("enable_ctx_exports")) {
      flags = [...(flags ?? []), "enable_ctx_exports"];
    }
  }
  if (flags) {
    const line = `compatibilityFlags: ${toSource(flags)},`;
    source = /compatibilityFlags: /.test(source)
      ? replaceOnce(source, /compatibilityFlags: \[[^\]]*\],/, line)
      : replaceOnce(source, /(\n    compatibilityDate: [^\n]+)/, (match) => `${match}\n    ${line}`);
  }
  if (settings.observability) {
    source = replaceOnce(source, /observability: \{[^}]*\},/, `observability: ${toSource(settings.observability)},`);
  }

  // Assets: take the template's list, unless the owner wrote one of their own.
  const { runWorkerFirst, ...assets } = settings.assets ?? {};
  const ownList = Array.isArray(runWorkerFirst) && !isTemplateList(runWorkerFirst, source);
  if (ownList || runWorkerFirst === true) {
    source = replaceOnce(source, /runWorkerFirst: \[[\s\S]*?\n      \],/, `runWorkerFirst: ${toSource(runWorkerFirst)},`);
  }
  for (const [key, value] of Object.entries(assets)) {
    source = replaceOnce(source, "    assets: {\n", `    assets: {\n      ${key}: ${toSource(value)},\n`);
  }
  for (const key of ["workersDev", "previewUrls", "domains"]) {
    if (settings[key] !== undefined) {
      source = replaceOnce(source, /\n    env: \{\n/, `\n    ${key}: ${toSource(settings[key])},\n    env: {\n`);
    }
  }

  const extra = [];
  for (const [name, binding] of Object.entries(settings.env)) {
    // The config makes the address from SITE_DOMAIN; keep only a different one.
    if (name === "SITE_URL" && (binding.value === "" || binding.value === siteUrl)) continue;
    const line = new RegExp(`^( *)(?:// )?${name}: bindings\\..*,$`, "m");
    if (line.test(source)) source = replaceOnce(source, line, (_, indent) => `${indent}${name}: ${bindingSource(binding)},`);
    else extra.push(`      ${name}: ${bindingSource(binding)},\n`);
  }
  if (extra.length > 0) {
    source = replaceOnce(source, /(\n    env: \{\n[\s\S]*?)(\n    \},\n)/, (_, body, end) => `${body}\n\n      // This site's own bindings.\n${extra.join("").trimEnd()}${end}`);
  }

  const scheduled = settings.triggers.filter((trigger) => trigger.type === "scheduled");
  const queues = settings.triggers.filter((trigger) => trigger.type === "queue");
  const triggerSource = ({ type, ...options }) => `triggers.${type}(${toSource(options)}),`;
  if (/^ *triggers\.scheduled/m.test(source)) {
    if (scheduled.length > 0) {
      source = replaceOnce(source, /^( *)triggers\.scheduled\(.*\),$/m, (_, indent) => scheduled.map((t) => indent + triggerSource(t)).join("\n"));
    }
    if (queues.length > 0) {
      source = replaceOnce(source, /^( *)\/\/ triggers\.queue\(.*\),$/m, (_, indent) => queues.map((t) => indent + triggerSource(t)).join("\n"));
    }
  } else if (settings.triggers.length > 0) {
    source = replaceOnce(source, /\n    env: \{\n/, `\n    triggers: [${settings.triggers.map((t) => triggerSource(t).slice(0, -1)).join(", ")}],\n    env: {\n`);
    source = replaceOnce(source, 'import { bindings, defineConfig } from "cf/config";', 'import { bindings, defineConfig, triggers } from "cf/config";');
  }
  return source;
}

/** True for a `run_worker_first` list that the template shipped, now or before. */
function isTemplateList(list, templateSource) {
  const current = templateSource.match(/runWorkerFirst: \[([\s\S]*?)\n      \],/)?.[1].match(/"[^"]+"/g)?.map((s) => s.slice(1, -1)) ?? [];
  return [current, ["/*", "!/_astro/*"]].some((known) => JSON.stringify(known) === JSON.stringify(list));
}

// ---------------------------------------------------------------------------
// The other files of the site
// ---------------------------------------------------------------------------

/** The settings in `.site-config` that the new configs read, from the old ones. */
export function planSiteConfig(text, { name, accountId }) {
  const get = (key) => text.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1].trim();
  const problems = [];
  let result = text;
  const add = (key, value) => {
    const line = `${key}=${value}`;
    result = new RegExp(`^${key}=`, "m").test(result)
      ? result.replace(new RegExp(`^${key}=.*$`, "m"), () => line)
      : `${result.replace(/\n*$/, "\n")}${line}\n`;
  };
  // The live site has the name in the Wrangler file, whatever .site-config says.
  if (name && name !== "anglesite-site" && name !== get("CF_PROJECT_NAME")) add("CF_PROJECT_NAME", name);
  if (name === "anglesite-site" && filled(get("CLOUDFLARE_ACCOUNT_ID")) && !get("CF_PROJECT_NAME")) add("CF_PROJECT_NAME", name);
  if (accountId) {
    if (!get("CLOUDFLARE_ACCOUNT_ID")) add("CLOUDFLARE_ACCOUNT_ID", accountId);
    else if (get("CLOUDFLARE_ACCOUNT_ID") !== accountId) {
      problems.push("wrangler.jsonc and .site-config name two different Cloudflare accounts. Ask the owner which one has the live site, and correct the other.");
    }
  }
  return { text: result, problems };
}

const NO_LONGER_USED = ["@astrojs/cloudflare", "@astrojs/compiler-rs", "wrangler"];
const NEW_PACKAGES = ["cf", "@cloudflare/vite-plugin", "vite"];
const NEW_SCRIPTS = ["preview", "deploy", "predeploy", "ai-preview", "ai-worker"];
/** What the template had in these scripts before. Anything else is the owner's. */
const OLD_SCRIPTS = [
  "astro preview",
  "wrangler deploy",
  "wrangler types",
  "npm run build && wrangler dev",
  "npm run build && wrangler deploy",
  "tsx scripts/pre-deploy-check.ts",
  "npm run build && tsx scripts/pre-deploy-check.ts",
  "astro build && tsx scripts/pre-deploy-check.ts",
  "astro build && tsx scripts/pre-deploy-check.ts && npx wrangler pages deploy dist/ --commit-dirty=true",
];

/** package.json with `cf` in place of Wrangler. Keeps all that the owner added. */
export function convertPackageJson(text, templateText) {
  const pkg = JSON.parse(text);
  const template = JSON.parse(templateText);
  const byHand = [];
  for (const group of ["dependencies", "devDependencies"]) {
    for (const name of NO_LONGER_USED) delete pkg[group]?.[name];
  }
  pkg.devDependencies ??= {};
  for (const name of NEW_PACKAGES) {
    delete pkg.dependencies?.[name];
    pkg.devDependencies[name] = template.devDependencies[name];
  }
  pkg.devDependencies = Object.fromEntries(Object.entries(pkg.devDependencies).sort(([a], [b]) => (a < b ? -1 : 1)));
  pkg.scripts ??= {};
  if (pkg.scripts["cf-typegen"] === "wrangler types") delete pkg.scripts["cf-typegen"];
  for (const name of NEW_SCRIPTS) {
    const current = pkg.scripts[name];
    if (current === undefined || OLD_SCRIPTS.includes(current)) pkg.scripts[name] = template.scripts[name];
    else if (current !== template.scripts[name]) {
      byHand.push(`package.json: the script "${name}" is the owner's own (${current}). Combine it with the template's: ${template.scripts[name]}`);
    }
  }
  for (const [name, command] of Object.entries(pkg.scripts)) {
    if (!NEW_SCRIPTS.includes(name) && /\bwrangler\b/.test(command)) byHand.push(`package.json: the script "${name}" still starts Wrangler (${command}).`);
  }
  return { text: `${JSON.stringify(pkg, null, 2)}\n`, byHand };
}

const OUTPUT = '  // Every page is a file in dist/. worker/site/ publishes it.\n  output: "static",\n';

/** astro.config.ts without the Cloudflare adapter and what came with it. */
export function convertAstroConfig(text) {
  let source = text
    .replace(/^import cloudflare from "@astrojs\/cloudflare";\n/m, "")
    .replace(/^import prerenderByDefault from .*prerender-by-default.*\n/m, "")
    .replace(/import \{ defineConfig, sessionDrivers \} from "astro\/config";/, 'import { defineConfig } from "astro/config";')
    // Each setting, with the comment right above it.
    .replace(/(?:^ {2}\/\/.*\n)*^ {2}adapter: (?:isDev \? undefined : )?cloudflare\([^)]*\),\n/m, "")
    .replace(/(?:^ {2}\/\/.*\n)*^ {2}session: \{ driver: sessionDrivers\.lruCache\(\) \},\n/m, "")
    .replace(/(?:^ {2}\/\/.*\n)*^ {2}output: isDev \? "(?:static|server)" : "(?:static|server)",\n/m, OUTPUT)
    .replace(/(?:^ {2}\/\/.*\n)*^ {2}\/\/.*@astrojs\/cloudflare.*\n(?:^ {2}\/\/.*\n)*^ {2}output: "static",\n/m, OUTPUT)
    .replace(/^ *\.\.\.\(isDev \? \[\] : \[prerenderByDefault\(\)\]\),\n/m, "");
  // Comments that explain the adapter.
  source = source
    .replace(/ The Cloudflare adapter is wired only for[\s\S]*?\n \*\n/, "\n *\n")
    .replace(/ It logs a warning about\n(?: *\/\/.*\n)+/, "\n");
  // One template version had this integration in the file itself.
  source = source.replace(/(?:^const EXPLICIT_ON_DEMAND = .*\n\n?)?(?:^\/\*\*\n(?: \*.*\n)*)?^function prerenderByDefault\(\)[\s\S]*?\n\}\n\n?/m, "");
  if (!/\bAstroIntegration\b(?![^\n]*from "astro")/.test(source)) source = source.replace(/^import type \{ AstroIntegration \} from "astro";\n/m, "");

  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const byHand = [];
  for (const [pattern, what] of [
    [/@astrojs\/cloudflare|\badapter\s*:/, "still sets an adapter"],
    [/\boutput\s*:(?!\s*"static")/, 'sets `output` to something other than "static"'],
    [/sessionDrivers|\bsession\s*:/, "still sets a session driver"],
    [/prerenderByDefault|EXPLICIT_ON_DEMAND/, "still uses prerenderByDefault"],
    [/\bredirects\s*:/, "has `redirects`. Write them in public/_redirects too, so that they stay real redirects"],
  ]) {
    if (pattern.test(code)) byHand.push(`astro.config.ts ${what}.`);
  }
  return { text: source, byHand };
}

/** The GitHub workflow: scan the build, and publish with the site's own script. */
export function convertWorkflow(text) {
  const source = text
    .replace(/^ *- "wrangler\.jsonc"\n/m, "")
    .replace(/- name: Build\n((?:.*\n)?) *run: npm run build\n/, (_, guard) => `- name: Build and scan\n${guard}        run: npm run predeploy\n`)
    .replace(/run: npx wrangler deploy\b/, "run: npm run ai-worker -- deploy site");
  const byHand = /\bwrangler\b/i.test(source.replace(/^\s*#.*$/gm, "")) ? [".github/workflows/deploy.yml still uses Wrangler."] : [];
  return { text: source, byHand };
}

// ---------------------------------------------------------------------------
// Looking at the site
// ---------------------------------------------------------------------------

function walk(dir, files = []) {
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, files);
    else files.push(path);
  }
  return files;
}

/** What needs a server for each request, and so has no place in plain files. */
export function findServerCode(siteDir) {
  const found = [];
  for (const file of walk(join(siteDir, "src"))) {
    if (!/\.(astro|[cm]?[jt]sx?|mdx?)$/.test(file)) continue;
    const name = file.slice(siteDir.length + 1).replaceAll("\\", "/");
    if (/^\s*export\s+const\s+prerender\s*=\s*false\b/m.test(readFileSync(file, "utf-8"))) found.push(name);
    else if (/^src\/actions(\/index)?\.[jt]s$/.test(name)) found.push(name);
  }
  return found;
}

function siteReader(siteDir) {
  return (file) => {
    const path = join(siteDir, file);
    return existsSync(path) ? readFileSync(path, "utf-8") : undefined;
  };
}

/** Everything `convert` would do, and everything that stops it. */
export function planMove(siteDir, { byHand: accepted = [] } = {}) {
  const read = siteReader(siteDir);
  const blockers = [];
  const byHand = [];
  const notes = [];
  const files = {};

  let wranglerFiles = [];
  try {
    wranglerFiles = readWranglerFiles(read);
  } catch (error) {
    blockers.push(error.message);
  }
  for (const name of ["wrangler.json", "wrangler.toml"]) {
    if (read(name) !== undefined) blockers.push(`${name} is not from Anglesite. Compare it with wrangler.jsonc first, and keep only one.`);
  }
  for (const page of findServerCode(siteDir)) {
    blockers.push(`${page} runs on a server for each visit. The new setup publishes finished pages, so this site stays on Wrangler until that page can be built ahead.`);
  }

  const siteConfig = read(".site-config") ?? "";
  const site = wranglerFiles.find(({ worker }) => worker === "site");
  const domain = siteConfig.match(/^SITE_DOMAIN=(.+)$/m)?.[1].trim();
  for (const { file, worker, raw } of wranglerFiles) {
    const settings = toSettings(raw, worker);
    const open = settings.leftovers.filter((key) => !accepted.includes(key) && !accepted.includes(`${file}:${key}`));
    for (const key of open) blockers.push(`${file}: "${key}" has no automatic equal.`);
    for (const key of settings.leftovers.filter((k) => !open.includes(k))) byHand.push(`worker/${worker}/cloudflare.config.ts: add the equal of "${key}" from ${file}.`);
    notes.push(...settings.notes.map((note) => `${file}: ${note}`));
    const target = `worker/${worker}/cloudflare.config.ts`;
    files[target] = renderConfig(readFileSync(join(TEMPLATE, target), "utf-8"), settings, {
      raw,
      siteUrl: domain && `https://${domain}`,
    });
  }

  const plannedConfig = planSiteConfig(siteConfig, { name: site?.raw.name, accountId: site?.raw.account_id });
  blockers.push(...plannedConfig.problems);
  if (plannedConfig.text !== siteConfig) notes.push(".site-config: CF_PROJECT_NAME or CLOUDFLARE_ACCOUNT_ID changes to what the live site uses.");
  files[".site-config"] = plannedConfig.text;

  const convert = (file, change) => {
    const text = read(file);
    if (text === undefined) return;
    const result = change(text);
    files[file] = result.text;
    byHand.push(...result.byHand);
  };
  convert("package.json", (text) => convertPackageJson(text, readFileSync(join(TEMPLATE, "package.json"), "utf-8")));
  convert("astro.config.ts", convertAstroConfig);
  convert(".github/workflows/deploy.yml", convertWorkflow);
  convert(".gitignore", (text) => ({
    text: /^\.cloudflare\/?$/m.test(text) ? text : `${text.replace(/\n*$/, "\n")}.cloudflare\n`,
    byHand: [],
  }));

  return {
    /** "wrangler": has to move. "cf": has moved. "none": no Worker settings at all. */
    state: wranglerFiles.length > 0 || blockers.length > 0 ? "wrangler" : read("worker/site/cloudflare.config.ts") ? "cf" : "none",
    blockers,
    byHand,
    notes,
    files,
    remove: [...wranglerFiles.map(({ file }) => file), "src/integrations/prerender-by-default.ts"].filter((file) => read(file) !== undefined),
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const list = (title, items) => (items.length ? `\n${title}\n${items.map((item) => `  - ${item}`).join("\n")}` : "");

function check(siteDir, options) {
  const { state, blockers, notes } = planMove(siteDir, options);
  if (state !== "wrangler") {
    console.log(state === "cf" ? "This site uses cf. There is nothing to move." : "This site has no Cloudflare settings yet. There is nothing to move.");
    return 0;
  }
  console.log(`This site uses Wrangler.${blockers.length ? "" : " It can move to cf."}${list("What stops the move:", blockers)}${list("Notes:", notes)}`);
  return blockers.length ? 1 : 0;
}

function git(siteDir, ...args) {
  return execFileSync("git", args, { cwd: siteDir, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
}

function convertSite(siteDir, options) {
  const plan = planMove(siteDir, options);
  if (plan.state !== "wrangler") return check(siteDir, options);
  let unsaved;
  try {
    unsaved = git(siteDir, "status", "--porcelain").trim() !== "";
  } catch {
    plan.blockers.push("This folder is not a git repository, so there would be no way back.");
  }
  if (unsaved) plan.blockers.push("Some files are not committed. Save a snapshot first, so there is a way back.");
  if (plan.blockers.length) {
    console.error(`Nothing was changed.${list("What stops the move:", plan.blockers)}`);
    return 1;
  }

  // The Workers that the site never had come along too, as the template ships them.
  for (const entry of readdirSync(join(TEMPLATE, "worker"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const file of ["cloudflare.config.ts", "vite.config.ts"]) {
      const target = join("worker", entry.name, file);
      mkdirSync(dirname(join(siteDir, target)), { recursive: true });
      cpSync(join(TEMPLATE, target), join(siteDir, target));
    }
  }
  for (const file of ["worker/site-config.ts", "scripts/worker.ts"]) {
    mkdirSync(dirname(join(siteDir, file)), { recursive: true });
    cpSync(join(TEMPLATE, file), join(siteDir, file));
  }
  for (const [file, text] of Object.entries(plan.files)) writeFileSync(join(siteDir, file), text);
  for (const file of plan.remove) rmSync(join(siteDir, file));

  console.log(
    `Converted. Nothing is published, and the live site has not changed.${list("Written:", Object.keys(plan.files))}${list("Removed (git has them):", plan.remove)}${list("Left to do by hand:", plan.byHand)}${list("Notes:", plan.notes)}`,
  );
  return 0;
}

/** A binding as `verify` compares it: the same words for both tools. */
const normalize = (type, options) => JSON.stringify([type, ...Object.entries(options).filter(([key]) => key !== "type").sort()]);
const CF_TYPES = { "analytics-engine-dataset": "analyticsEngineDataset", "send-email": "sendEmail" };

/** What the old settings have and the loaded new config doesn't. */
export function findDifferences(settings, raw, config, worker) {
  const differences = [];
  const now = config.worker;
  if (worker !== "site" && raw.name && now.name !== raw.name) differences.push(`the name was ${raw.name} and is ${now.name}`);
  if (raw.compatibility_date && now.compatibilityDate !== raw.compatibility_date) differences.push("the compatibility date is different");
  for (const flag of settings.compatibilityFlags ?? []) {
    if (!now.compatibilityFlags?.includes(flag)) differences.push(`the compatibility flag ${flag} is missing`);
  }
  for (const [name, binding] of Object.entries(settings.env)) {
    const current = now.env?.[name];
    if (name === "SITE_URL" && binding.value === "") continue;
    if (!current) differences.push(`${name} is missing`);
    else if (normalize(CF_TYPES[current.type] ?? current.type, current) !== normalize(binding.type, binding)) differences.push(`${name} is different`);
  }
  for (const trigger of settings.triggers) {
    const same = now.triggers?.some((t) => normalize(t.type, t) === normalize(trigger.type, trigger));
    if (!same) differences.push(`the trigger ${trigger.schedule ?? trigger.name} is missing`);
  }
  if (raw.durable_objects && now.exports?.WebAuthnObject?.storage !== "sqlite") differences.push("the passkey store (WebAuthnObject) is missing");
  for (const key of ["domains", "workersDev", "previewUrls"]) {
    if (settings[key] !== undefined && JSON.stringify(now[key]) !== JSON.stringify(settings[key])) differences.push(`${key} is different`);
  }
  return differences;
}

async function verify(siteDir) {
  const before = readWranglerFiles((file) => {
    try {
      return git(siteDir, "show", `HEAD:./${file}`);
    } catch {
      return undefined;
    }
  });
  if (before.length === 0) {
    console.error("The last commit has no Wrangler files to compare with. Run this before you commit the move.");
    return 1;
  }
  const problems = [];
  for (const { file, worker, raw } of before) {
    const path = join(siteDir, "worker", worker, "cloudflare.config.ts");
    if (!existsSync(path)) {
      problems.push(`${file}: worker/${worker}/cloudflare.config.ts does not exist.`);
      continue;
    }
    let exported;
    try {
      ({ default: exported } = await import(pathToFileURL(path).href));
    } catch (error) {
      if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
      throw new Error(`The new packages are not installed. Run npm install first. (${error.message.split("\n")[0]})`);
    }
    const config = typeof exported === "function" ? await exported({ isPreview: false, mode: "production" }) : exported;
    if (worker === "site" && raw.name !== "anglesite-site" && config.worker.name !== raw.name) {
      problems.push(`wrangler.jsonc: the live site is ${raw.name}, but CF_PROJECT_NAME in .site-config makes it ${config.worker.name}.`);
    }
    problems.push(...findDifferences(toSettings(raw, worker), raw, config, worker).map((difference) => `${file}: ${difference}.`));
  }
  const entry = siteReader(siteDir)("worker/site-entry.js") ?? "";
  if (!entry.includes("exports?.WebAuthnObject")) {
    problems.push("worker/site-entry.js is an older version: passkeys would stop working. Bring it up to date with the template.");
  }
  if (problems.length) {
    console.error(`The new settings don't match the old ones.${list("Differences:", problems)}`);
    return 1;
  }
  console.log(`The new settings of ${before.length} Worker${before.length === 1 ? "" : "s"} match the old ones.`);
  return 0;
}

const USAGE = "Usage: node migrate-to-cf.mjs check|convert|verify [site-directory] [--by-hand <key>,<key>]";

async function main(argv) {
  const byHand = [];
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--by-hand") byHand.push(...(argv[++i] ?? "").split(","));
    else rest.push(argv[i]);
  }
  const [command, dir = ".", ...extra] = rest;
  const commands = { check, convert: convertSite, verify };
  if (!Object.hasOwn(commands, command ?? "") || extra.length > 0 || dir.startsWith("-")) {
    console.error(USAGE);
    return 2;
  }
  try {
    return await commands[command](resolve(dir), { byHand });
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (basename(process.argv[1] ?? "") === "migrate-to-cf.mjs") {
  process.exit(await main(process.argv.slice(2)));
}
