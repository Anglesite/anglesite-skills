/**
 * QR code generation + UTM parameter utilities.
 *
 * Enforces UTM best practices automatically:
 * - All values lowercased
 * - Spaces replaced with dashes
 * - Platform names stripped of .com
 * - Medium validated against standard channel types
 * - Redundancy between params flagged
 *
 * Used by the /anglesite:qr skill and available for ad agency handoffs.
 *
 * Run:
 *   npm run ai-qr                                  # homepage code → homepage.svg
 *   npm run ai-qr -- --path /menu --label table-tent # page code → table-tent.svg
 */

import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface UtmParams {
  source: string;
  medium: string;
  campaign: string;
  term?: string;
  content?: string;
}

export interface QrEntry {
  file: string;
  url: string;
  label: string;
}

// ---------------------------------------------------------------------------
// Valid medium values (aligned with GA4 default channel groupings)
// ---------------------------------------------------------------------------

export const VALID_MEDIUMS = [
  "print",
  "email",
  "paid-social",
  "organic-social",
  "cpc",
  "display",
  "referral",
  "affiliate",
  "video",
  "audio",
  "sms",
  "push",
  "qr",
] as const;

// ---------------------------------------------------------------------------
// UTM value sanitization
// ---------------------------------------------------------------------------

/**
 * Sanitize a UTM parameter value following best practices:
 * - Lowercase
 * - Spaces → dashes
 * - Strip .com/.org/.net suffixes
 * - Remove special characters (keep alphanumeric, dashes, underscores)
 * - Collapse multiple dashes
 * - Trim leading/trailing dashes
 *
 * @param value - Raw UTM parameter value to sanitize
 * @returns Cleaned, lowercase, dash-separated string safe for UTM use
 */
export function sanitizeUtmValue(value: string): string {
  return value
    .toLowerCase()
    .replace(/\.(?:com|org|net|io|co)$/g, "")
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
}

// ---------------------------------------------------------------------------
// UTM validation
// ---------------------------------------------------------------------------

/**
 * Validate UTM params against best practices.
 * Returns an array of warning/error strings (empty = valid).
 *
 * @param params - UTM parameters to validate
 * @returns Array of warning/error messages; empty if all params are valid
 */
export function validateUtmParams(params: UtmParams): string[] {
  const errors: string[] = [];

  if (!params.source) errors.push("utm_source is required (e.g., facebook, newsletter, qr).");
  if (!params.medium) errors.push("utm_medium is required (e.g., email, paid-social, print).");
  if (!params.campaign) errors.push("utm_campaign is required (e.g., spring-sale-2026).");

  const mediums: readonly string[] = VALID_MEDIUMS;
  if (params.medium && !mediums.includes(params.medium)) {
    const sanitized = sanitizeUtmValue(params.medium);
    if (!mediums.includes(sanitized)) {
      errors.push(
        `utm_medium "${params.medium}" is not a standard channel type. ` +
        `Use one of: ${VALID_MEDIUMS.join(", ")}. ` +
        `The medium describes the channel (email, print), not the platform (mailchimp, facebook).`,
      );
    }
  }

  if (
    params.source &&
    params.medium &&
    sanitizeUtmValue(params.source) === sanitizeUtmValue(params.medium)
  ) {
    errors.push(
      `Redundant: utm_source and utm_medium are both "${params.source}". ` +
      `Source identifies the platform, medium identifies the channel type.`,
    );
  }

  return errors;
}

// ---------------------------------------------------------------------------
// URL builders
// ---------------------------------------------------------------------------

/**
 * Append UTM parameters to a URL. Auto-sanitizes all values.
 *
 * @param baseUrl - Absolute URL to append UTM query parameters to
 * @param params - UTM parameters (source, medium, campaign, and optional term/content)
 * @returns Full URL string with sanitized UTM query parameters
 */
export function buildUtmUrl(baseUrl: string, params: UtmParams): string {
  const url = new URL(baseUrl);

  url.searchParams.set("utm_source", sanitizeUtmValue(params.source));
  url.searchParams.set("utm_medium", sanitizeUtmValue(params.medium));
  url.searchParams.set("utm_campaign", sanitizeUtmValue(params.campaign));

  if (params.term) {
    url.searchParams.set("utm_term", sanitizeUtmValue(params.term));
  }
  if (params.content) {
    url.searchParams.set("utm_content", sanitizeUtmValue(params.content));
  }

  return url.toString();
}

/**
 * Build a QR-specific URL with print UTM params.
 *
 * @param baseUrl - Absolute URL the QR code should point to
 * @param label - Optional campaign label for the QR code (defaults to "website")
 * @returns URL string with source=qr, medium=print, and the given campaign label
 */
export function buildQrUrl(baseUrl: string, label?: string): string {
  return buildUtmUrl(baseUrl, {
    source: "qr",
    medium: "print",
    campaign: label ? sanitizeUtmValue(label) : "website",
  });
}

/**
 * Sanitize a path for use in Cloudflare _redirects.
 * Ensures it starts with /, replaces spaces with dashes,
 * and removes non-URL-safe characters.
 */
function sanitizePath(path: string): string {
  let clean = path
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9/_.-]/g, "");
  if (!clean.startsWith("/")) clean = `/${clean}`;
  return clean;
}

/**
 * Generate a `_redirects` line.
 * Format: /slug /target?utm_params 301
 *
 * @param slug - Short path (e.g., "/go/spring") that visitors will be redirected from
 * @param targetPath - Destination path on the site to redirect to
 * @param utmParams - Optional UTM parameters appended as query string to the target
 * @returns A single _redirects line with a 301 status code
 */
export function buildRedirectLine(
  slug: string,
  targetPath: string,
  utmParams?: UtmParams,
): string {
  const safeSlug = sanitizePath(slug);
  const safeTarget = sanitizePath(targetPath);

  if (!utmParams) {
    return `${safeSlug} ${safeTarget} 301`;
  }

  // Build query string from UTM params
  const qs = new URLSearchParams();
  qs.set("utm_source", sanitizeUtmValue(utmParams.source));
  qs.set("utm_medium", sanitizeUtmValue(utmParams.medium));
  qs.set("utm_campaign", sanitizeUtmValue(utmParams.campaign));
  if (utmParams.term) qs.set("utm_term", sanitizeUtmValue(utmParams.term));
  if (utmParams.content) qs.set("utm_content", sanitizeUtmValue(utmParams.content));

  return `${safeSlug} ${safeTarget}?${qs.toString()} 301`;
}

// ---------------------------------------------------------------------------
// UTM parsing and description
// ---------------------------------------------------------------------------

/**
 * Extract UTM parameters from a URL string.
 *
 * @param url - Absolute URL potentially containing UTM query parameters
 * @returns Parsed UTM parameters; fields are empty strings if missing or URL is invalid
 */
export function parseUtmParams(url: string): UtmParams {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { source: "", medium: "", campaign: "" };
  }
  return {
    source: parsed.searchParams.get("utm_source") || "",
    medium: parsed.searchParams.get("utm_medium") || "",
    campaign: parsed.searchParams.get("utm_campaign") || "",
    term: parsed.searchParams.get("utm_term") || undefined,
    content: parsed.searchParams.get("utm_content") || undefined,
  };
}

/**
 * Generate a plain-language description of a UTM source.
 *
 * @param params - UTM parameters to describe
 * @returns Human-readable sentence describing the traffic source
 */
export function describeUtmSource(params: UtmParams): string {
  const source = params.source;
  const medium = params.medium;
  const campaign = params.campaign;

  if (medium === "print" && source === "qr") {
    return `visitors who scanned your "${campaign}" QR code`;
  }

  if (medium === "email") {
    return `visitors from your "${campaign}" email via ${source}`;
  }

  if (medium === "paid-social") {
    return `visitors from your "${campaign}" ad on ${source}`;
  }

  if (medium === "cpc") {
    return `visitors from your "${campaign}" search ad on ${source}`;
  }

  if (medium === "organic-social") {
    return `visitors from your "${campaign}" post on ${source}`;
  }

  if (medium === "referral") {
    return `visitors referred by ${source} (${campaign})`;
  }

  return `visitors from ${source} via ${medium} (${campaign})`;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

/**
 * Format a summary of generated QR codes.
 *
 * @param entries - Array of QR code entries with file path, URL, and label
 * @returns Multi-line report listing each generated QR code, or a "none" message
 */
export function formatQrReport(entries: QrEntry[]): string {
  if (entries.length === 0) {
    return "No QR codes generated.";
  }

  const count = entries.length;
  const lines = entries.map((e) => `  - ${e.file} → ${e.url}`);
  return (
    `Generated ${count} QR code${count !== 1 ? "s" : ""} in public/images/qr/:\n` +
    lines.join("\n")
  );
}

// ---------------------------------------------------------------------------
// CLI arguments
// ---------------------------------------------------------------------------

/** What one `npm run ai-qr` invocation should generate. */
export interface QrTarget {
  /** Site-relative path the code points at, e.g. `/menu`. */
  path: string;
  /** Campaign label; also the output file name (`<label>.svg`). */
  label: string;
}

/**
 * Parse `--path` and `--label`. With no arguments the target is the homepage,
 * labelled `homepage`. A page without a label is labelled from its path.
 *
 * @throws Error for unknown flags, missing values, or a label that sanitizes to nothing.
 */
export function parseQrArgs(argv: string[]): QrTarget {
  let path = "/";
  let rawLabel: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag !== "--path" && flag !== "--label") {
      throw new Error(`Unknown argument "${flag}". Usage: npm run ai-qr -- [--path /page] [--label name]`);
    }
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${flag} needs a value`);
    }
    if (flag === "--path") path = sanitizePath(value);
    else rawLabel = value;
    i++;
  }
  const fallback = path === "/" ? "homepage" : path.replace(/^\/|\/$/g, "").replace(/\//g, "-");
  const label = sanitizeUtmValue(rawLabel ?? fallback);
  if (!label) throw new Error("--label must contain letters or numbers");
  return { path, label };
}

// ---------------------------------------------------------------------------
// Main script (only runs when executed directly)
// ---------------------------------------------------------------------------

if (process.argv[1]?.endsWith("qr-generate.ts")) {
  (async () => {
    const QRCode = (await import("qrcode")).default;
    const { readFileSync } = await import("node:fs");
    const { writeFileSync } = await import("node:fs");
    const { readConfig } = await import("./config.js");

    let target: QrTarget;
    try {
      target = parseQrArgs(process.argv.slice(2));
    } catch (err) {
      console.error((err as Error).message);
      process.exit(2);
    }

    const siteDomain = readConfig("SITE_DOMAIN");
    if (!siteDomain) {
      console.error("SITE_DOMAIN not set in .site-config. Run /anglesite:deploy first.");
      process.exit(1);
    }

    const siteUrl = `https://${siteDomain}`;
    const outDir = resolve("public/images/qr");
    mkdirSync(outDir, { recursive: true });

    // Read primary color for branding
    const cssPath = resolve("src/styles/global.css");
    let primaryColor = "#2563eb";
    if (existsSync(cssPath)) {
      const css = readFileSync(cssPath, "utf-8");
      const match = css.match(/--color-primary:\s*([^;]+);/);
      if (match) primaryColor = match[1].trim();
    }

    const targetUrl = buildQrUrl(`${siteUrl}${target.path === "/" ? "" : target.path}`, target.label);
    const svg = await QRCode.toString(targetUrl, {
      type: "svg",
      color: { dark: primaryColor, light: "#ffffff" },
      margin: 2,
    });

    const file = `${target.label}.svg`;
    writeFileSync(resolve(outDir, file), svg);

    console.log(formatQrReport([{ file, url: targetUrl, label: target.label }]));
  })().catch((err) => {
    console.error("QR generation failed:", err.message);
    process.exit(1);
  });
}
