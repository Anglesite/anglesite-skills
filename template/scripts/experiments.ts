// ---------------------------------------------------------------------------
// Experiment configuration types and helpers
// ---------------------------------------------------------------------------

/** A single experiment definition as written in experiments.config.ts */
export interface ExperimentEntry {
  page: string;
  variants: string[];
  weights: number[];
  metric: string;
  active?: boolean;
}

/** The top-level config object keyed by experiment ID */
export type ExperimentConfig = Record<string, ExperimentEntry>;

/** A parsed experiment with its ID attached */
export interface Experiment {
  id: string;
  page: string;
  variants: string[];
  weights: number[];
  metric: string;
  active: boolean;
}

/**
 * Parse an experiment config object into an array of Experiment records.
 * @param config - The raw config keyed by experiment ID
 * @returns Array of parsed experiments with defaults applied
 */
export function parseExperiments(config: ExperimentConfig): Experiment[] {
  return Object.entries(config).map(([id, entry]) => ({
    id,
    page: entry.page,
    variants: entry.variants,
    weights: entry.weights,
    metric: entry.metric,
    active: entry.active ?? true,
  }));
}

/**
 * Find the active experiment for a given URL pathname.
 * @param pathname - The request pathname (e.g. "/pricing")
 * @param experiments - Array of parsed experiments
 * @returns The matching active experiment, or undefined
 */
export function getActiveExperiment(
  pathname: string,
  experiments: Experiment[],
): Experiment | undefined {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  return experiments.find(
    (exp) => exp.active && exp.page === normalized,
  );
}

// ---------------------------------------------------------------------------
// Variant assignment
// ---------------------------------------------------------------------------

/**
 * Assign a variant based on weighted random selection.
 * @param variants - Array of variant names (e.g. ["control", "variant-a"])
 * @param weights - Corresponding weights (should sum to ~1.0)
 * @returns The selected variant name
 */
export function assignVariant(variants: string[], weights: number[]): string {
  const roll = Math.random();
  let cumulative = 0;
  for (let i = 0; i < weights.length; i++) {
    cumulative += weights[i];
    if (roll < cumulative) return variants[i];
  }
  // Rounding-error fallback: return last variant
  return variants[variants.length - 1];
}

// ---------------------------------------------------------------------------
// Cookie helpers
// ---------------------------------------------------------------------------

/**
 * Parse a variant assignment from a Cookie header.
 * @param cookieHeader - The raw Cookie header string
 * @param experimentId - The experiment ID to look up
 * @returns The assigned variant name, or undefined
 */
export function parseVariantCookie(
  cookieHeader: string,
  experimentId: string,
): string | undefined {
  const name = `exp_${experimentId}`;
  const pairs = cookieHeader.split(/;\s*/);
  for (const pair of pairs) {
    const [key, ...rest] = pair.split("=");
    if (key.trim() === name) return rest.join("=").trim();
  }
  return undefined;
}

/**
 * Serialize a Set-Cookie header for variant assignment.
 * @param experimentId - The experiment ID
 * @param variant - The assigned variant name
 * @returns A Set-Cookie header value
 */
export function serializeVariantCookie(
  experimentId: string,
  variant: string,
): string {
  return `exp_${experimentId}=${variant}; Path=/; SameSite=Lax; HttpOnly; Secure`;
}

// ---------------------------------------------------------------------------
// Variant pages
// ---------------------------------------------------------------------------

/** Experiment ids and variant names: lowercase letters, digits, hyphens. */
export const NAME_PATTERN = /^[a-z0-9-]+$/;

/**
 * The URL path a variant page is built to. Mirrors `resolveVariantPath` in
 * `worker/site-entry.js`, which serves it in place of the control.
 * @param experimentId - The experiment ID
 * @param variant - The variant name (not "control" — the control is the page itself)
 * @returns e.g. `/ab/homepage-hero/variant-a/`
 */
export function resolveVariantPath(experimentId: string, variant: string): string {
  return `/ab/${experimentId}/${variant}/`;
}

/**
 * The source file a variant page lives in, relative to the project root.
 * @returns e.g. `src/pages/ab/homepage-hero/variant-a.astro`
 */
export function variantSourcePath(experimentId: string, variant: string): string {
  return `${variantSourceDir(experimentId)}/${variant}.astro`;
}

/**
 * The directory holding an experiment's variant pages, relative to the
 * project root. `experimentId` must already match `NAME_PATTERN`.
 * @returns e.g. `src/pages/ab/homepage-hero`
 */
export function variantSourceDir(experimentId: string): string {
  return `src/pages/ab/${experimentId}`;
}

// ---------------------------------------------------------------------------
// experiments.json validation
// ---------------------------------------------------------------------------

/**
 * An entry in the project's `experiments.json` — the exact JSON array that is
 * published to the `active-experiments` KV key. The Worker reads `id`, `page`,
 * `variants`, `weights`, `metric`, and `active`; the rest is for people and
 * for the history record.
 */
export interface ExperimentDefinition extends Experiment {
  name?: string;
  hypothesis?: string;
  controlCopy?: string;
  variantCopy?: string;
  startedAt?: string;
}

/**
 * Validate the parsed contents of `experiments.json`.
 * @returns The definitions (empty when the shape is unusable) and one
 *   plain-language message per problem. No errors means safe to publish.
 */
export function validateExperiments(raw: unknown): {
  experiments: ExperimentDefinition[];
  errors: string[];
} {
  if (!Array.isArray(raw)) {
    return { experiments: [], errors: ["experiments.json must be a JSON array of experiments"] };
  }
  const errors: string[] = [];
  const seenIds = new Set<string>();
  const activePages = new Set<string>();
  raw.forEach((entry, i) => {
    const exp = (entry ?? {}) as Partial<ExperimentDefinition>;
    const label = typeof exp.id === "string" && exp.id ? `"${exp.id}"` : `#${i + 1}`;
    const fail = (message: string) => errors.push(`Experiment ${label}: ${message}`);

    if (typeof exp.id !== "string" || !NAME_PATTERN.test(exp.id)) {
      fail("id must use only lowercase letters, digits, and hyphens");
    } else if (seenIds.has(exp.id)) {
      fail("id is used more than once");
    } else {
      seenIds.add(exp.id);
    }
    if (typeof exp.page !== "string" || !exp.page.startsWith("/")) {
      fail('page must be a path starting with "/"');
    } else if (exp.page !== "/" && exp.page.endsWith("/")) {
      fail(`page must not end with "/" (use "${exp.page.replace(/\/+$/, "")}")`);
    }
    const variants = Array.isArray(exp.variants) ? exp.variants : [];
    if (variants.length < 2 || variants[0] !== "control") {
      fail('variants must list "control" first, then at least one variant');
    }
    if (variants.some((v) => typeof v !== "string" || !NAME_PATTERN.test(v))) {
      fail("variant names must use only lowercase letters, digits, and hyphens");
    }
    if (new Set(variants).size !== variants.length) fail("variant names must be unique");
    const weights = Array.isArray(exp.weights) ? exp.weights : [];
    if (
      weights.length !== variants.length ||
      weights.some((w) => typeof w !== "number" || !(w > 0))
    ) {
      fail("weights must be one positive number per variant");
    } else if (Math.abs(weights.reduce((sum, w) => sum + w, 0) - 1) > 0.001) {
      fail("weights must add up to 1");
    }
    if (typeof exp.metric !== "string" || !/^[a-z0-9-]{1,64}$/.test(exp.metric)) {
      fail("metric must be a short goal name using lowercase letters, digits, and hyphens");
    }
    if (exp.metric === "impression") {
      fail('metric cannot be "impression" — that name is reserved for counting visitors');
    }
    if (typeof exp.active !== "boolean") fail("active must be true or false");
    if (exp.active === true && typeof exp.page === "string") {
      if (activePages.has(exp.page)) fail(`another active experiment already uses ${exp.page}`);
      activePages.add(exp.page);
    }
  });
  return { experiments: errors.length ? [] : (raw as ExperimentDefinition[]), errors };
}
