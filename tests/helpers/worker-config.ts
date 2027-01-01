import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadWorkerConfig, type WorkerConfig } from "../../template/scripts/worker.js";

const templateDir = resolve(__dirname, "../../template");

/** The text of a Worker config that the template ships. */
export const workerConfigSource = (worker: string): string =>
  readFileSync(resolve(templateDir, "worker", worker, "cloudflare.config.ts"), "utf-8");

type LoadedWorker = WorkerConfig["worker"] & Record<string, any>;

/** A Worker config as the template ships it. */
export const shippedWorker = async (worker: string): Promise<LoadedWorker> =>
  (await loadWorkerConfig(worker, templateDir)).worker;

/**
 * A Worker config after the skills have done their work: every line that ships
 * commented out is switched on, and every placeholder has an id.
 */
export async function wiredWorker(worker: string, context = { isPreview: false }): Promise<LoadedWorker> {
  const source = workerConfigSource(worker)
    .replace(/^(\s*)\/\/ (\w+: bindings\.|triggers\.)/gm, "$1$2")
    .replace(/REPLACE_WITH_\w+/g, "00000000-0000-4000-8000-000000000000");
  const site = mkdtempSync(join(tmpdir(), "anglesite-wired-"));
  try {
    mkdirSync(join(site, "worker", worker), { recursive: true });
    cpSync(join(templateDir, "worker/site-config.ts"), join(site, "worker/site-config.ts"));
    const file = join(site, "worker", worker, "cloudflare.config.ts");
    writeFileSync(file, source);
    const { default: config } = await import(/* @vite-ignore */ pathToFileURL(file).href);
    return (typeof config === "function" ? config(context) : config).worker;
  } finally {
    rmSync(site, { recursive: true, force: true });
  }
}
