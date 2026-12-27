/**
 * Central CSP builder — generates Content-Security-Policy headers and
 * pre-deploy script allowlists based on active site providers.
 *
 * Reads ECOMMERCE_PROVIDER, BOOKING_PROVIDER, and TURNSTILE_SITE_KEY
 * from .site-config to determine which third-party domains to permit, and
 * SEARCH_ENABLED to permit the WebAssembly that on-site search runs on.
 *
 * @module
 */

import { readConfigFromString } from "./config.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Supported booking providers. Defined here (rather than imported from
 * `booking.ts`) so this central CSP module has no runtime or type dependency
 * on the optional provider helper modules — content-only sites can delete
 * `booking.ts`, `snipcart.ts`, etc. without having to edit this file (#364).
 */
export type BookingProvider = "cal" | "calendly";

/** Parsed provider configuration from .site-config */
export interface SiteProviders {
  ecommerce?: "stripe" | "polar" | "snipcart" | "shopify" | "paddle" | "lemonsqueezy";
  booking?: BookingProvider;
  comments?: "giscus";
  turnstile: boolean;
  /** When set, the podcast skill embeds a privacy-respecting YouTube iframe
   *  on episode pages. `.site-config` key: `PODCAST_VIDEO=youtube`. */
  podcastVideo?: "youtube";
  /** Advertising / analytics pixels installed via `/anglesite:tracking`.
   *  Each entry corresponds to a `TRACKING_*` key in `.site-config`. The
   *  pixels run inside Partytown's web worker; the loader domains still
   *  need to be permitted by the CSP and the pre-deploy script scan. */
  tracking?: TrackingPixels;
  /** On-site search set up via `/anglesite:search`. `.site-config` key:
   *  `SEARCH_ENABLED=true`. First-party, so it adds a permission, no domain. */
  search?: boolean;
}

/** Which advertising / analytics pixels are configured. */
export interface TrackingPixels {
  /** TRACKING_META_PIXEL_ID — Facebook / Instagram Ads pixel. */
  meta: boolean;
  /** TRACKING_GA4_ID — Google Analytics 4. Shares gtag.js with Google Ads. */
  ga4: boolean;
  /** TRACKING_GOOGLE_ADS_ID — Google Ads conversion tag. Shares gtag.js with GA4. */
  googleAds: boolean;
  /** TRACKING_LINKEDIN_PARTNER_ID — LinkedIn Insight Tag. */
  linkedin: boolean;
  /** TRACKING_TIKTOK_PIXEL_ID — TikTok Pixel. */
  tiktok: boolean;
  /** TRACKING_PINTEREST_TAG_ID — Pinterest Tag. */
  pinterest: boolean;
  /** TRACKING_X_PIXEL_ID — X / Twitter Pixel. */
  x: boolean;
  /** TRACKING_CLARITY_PROJECT_ID — Microsoft Clarity (heatmaps + session
   *  recording). Unlike the ad pixels above, Clarity runs on the MAIN THREAD,
   *  not in Partytown — its session recording needs direct DOM access. The
   *  loader domain still has to be allowlisted by the CSP and pre-deploy scan. */
  clarity: boolean;
}

/** CSP directives as arrays of domains per directive */
interface CSPDirectives {
  "script-src"?: string[];
  "style-src"?: string[];
  "img-src"?: string[];
  "connect-src"?: string[];
  "frame-src"?: string[];
}

// ---------------------------------------------------------------------------
// Provider-specific CSP builders
// ---------------------------------------------------------------------------

/**
 * CSP directives for on-site search.
 *
 * Pagefind's search code is WebAssembly served from the site's own origin.
 * Browsers refuse to compile any WebAssembly under a `script-src` without this
 * keyword. It does not permit `eval()` or inline scripts.
 * https://pagefind.app/docs/hosting/#content-security-policy-csp
 */
export function buildSearchCSP(): CSPDirectives {
  return {
    "script-src": ["'wasm-unsafe-eval'"],
  };
}

/** CSP directives for Polar checkout overlay */
export function buildPolarCSP(): CSPDirectives {
  return {
    "script-src": ["cdn.polar.sh"],
    "connect-src": ["api.polar.sh"],
    "frame-src": ["buy.polar.sh"],
  };
}

/** CSP directives for Snipcart checkout */
export function buildSnipcartCSP(): CSPDirectives {
  return {
    "script-src": ["cdn.snipcart.com"],
    "style-src": ["cdn.snipcart.com"],
    "connect-src": ["app.snipcart.com"],
    "frame-src": ["app.snipcart.com"],
  };
}

/**
 * CSP directives for the Shopify Buy Button SDK.
 *
 * The Buy Button SDK loads from sdks.shopifycdn.com, fetches product data
 * from the store's myshopify.com domain via the Storefront API, loads images
 * from cdn.shopify.com, and sends analytics to monorail-edge.shopifysvc.com.
 */
export function buildShopifyCSP(): CSPDirectives {
  return {
    "script-src": ["cdn.shopify.com", "sdks.shopifycdn.com"],
    "style-src": ["cdn.shopify.com"],
    "img-src": ["cdn.shopify.com"],
    "connect-src": ["*.myshopify.com", "monorail-edge.shopifysvc.com"],
  };
}

/**
 * CSP directives for Paddle.js.
 *
 * Paddle.js loads from cdn.paddle.com (production) or sandbox-cdn.paddle.com
 * (sandbox) and injects its overlay stylesheet (`paddle.css`) from the same
 * host; the checkout overlay is an iframe on buy.paddle.com /
 * sandbox-buy.paddle.com (checkout.paddle.com / sandbox-checkout.paddle.com
 * are kept for older Paddle.js builds); telemetry goes to log.paddle.com. Both sandbox
 * and production domains are included so sites work in test mode without CSP
 * changes.
 */
export function buildPaddleCSP(): CSPDirectives {
  return {
    "script-src": ["cdn.paddle.com", "sandbox-cdn.paddle.com"],
    "style-src": ["cdn.paddle.com", "sandbox-cdn.paddle.com"],
    "connect-src": ["log.paddle.com"],
    "frame-src": [
      "buy.paddle.com",
      "sandbox-buy.paddle.com",
      "checkout.paddle.com",
      "sandbox-checkout.paddle.com",
    ],
  };
}

/**
 * CSP directives for Lemon Squeezy.
 *
 * The checkout overlay loads a script from assets.lemonsqueezy.com and opens
 * the checkout in an iframe on *.lemonsqueezy.com.
 */
export function buildLemonSqueezyCSP(): CSPDirectives {
  return {
    "script-src": ["assets.lemonsqueezy.com"],
    "connect-src": ["api.lemonsqueezy.com"],
    "frame-src": ["*.lemonsqueezy.com"],
  };
}

/** CSP directives for a booking provider (Cal.com or Calendly). */
export function buildBookingCSP(provider: BookingProvider): CSPDirectives {
  if (provider === "cal") {
    return {
      "script-src": ["app.cal.com"],
      "style-src": ["app.cal.com"],
      "frame-src": ["app.cal.com"],
    };
  }
  return {
    "script-src": ["assets.calendly.com"],
    "style-src": ["assets.calendly.com"],
    // The popup overlay's close icon is an <img> served from assets.calendly.com.
    "img-src": ["assets.calendly.com"],
    "frame-src": ["calendly.com"],
  };
}

/** CSP directives for Cloudflare Turnstile */
export function buildTurnstileCSP(): CSPDirectives {
  return {
    "script-src": ["challenges.cloudflare.com"],
    "frame-src": ["challenges.cloudflare.com"],
  };
}

/** CSP directives for Giscus comments (loader script + iframe) */
export function buildGiscusCSP(): CSPDirectives {
  return {
    "script-src": ["giscus.app"],
    "frame-src": ["giscus.app"],
  };
}

/** CSP directives for the podcast YouTube embed (privacy-respecting nocookie). */
export function buildPodcastYouTubeCSP(): CSPDirectives {
  return {
    "frame-src": ["www.youtube-nocookie.com"],
  };
}

/**
 * CSP directives for the advertising / analytics pixels installed via
 * `/anglesite:tracking`. Pixels run inside Partytown's web worker, but the
 * worker still loads the platform's loader script over the network, so the
 * CSP and pre-deploy script scan must permit each loader domain. Only the
 * domains for *configured* platforms are returned — owners who only run
 * Meta and GA4 don't widen their CSP to LinkedIn or TikTok.
 */
export function buildTrackingCSP(pixels: TrackingPixels): CSPDirectives {
  const scriptSrc: string[] = [];
  const connectSrc: string[] = [];
  const imgSrc: string[] = [];

  if (pixels.meta) {
    scriptSrc.push("connect.facebook.net");
    connectSrc.push("connect.facebook.net", "www.facebook.com");
    imgSrc.push("www.facebook.com"); // 1x1 tracking pixel
  }
  if (pixels.ga4 || pixels.googleAds) {
    scriptSrc.push("www.googletagmanager.com");
    connectSrc.push(
      "www.google-analytics.com",
      "analytics.google.com",
      "stats.g.doubleclick.net",
    );
    imgSrc.push(
      "www.google-analytics.com",
      "www.googletagmanager.com",
      "www.google.com",
    );
  }
  if (pixels.linkedin) {
    scriptSrc.push("snap.licdn.com");
    connectSrc.push("px.ads.linkedin.com");
    imgSrc.push("px.ads.linkedin.com");
  }
  if (pixels.tiktok) {
    scriptSrc.push("analytics.tiktok.com");
    connectSrc.push("analytics.tiktok.com");
  }
  if (pixels.pinterest) {
    scriptSrc.push("s.pinimg.com");
    imgSrc.push("ct.pinterest.com");
  }
  if (pixels.x) {
    scriptSrc.push("static.ads-twitter.com");
    connectSrc.push("analytics.twitter.com");
    imgSrc.push("t.co", "analytics.twitter.com");
  }
  if (pixels.clarity) {
    // Microsoft Clarity loads on the main thread (not Partytown), but it still
    // pulls its tag script and beacons telemetry over the network, so both the
    // loader and the telemetry endpoint must be permitted.
    scriptSrc.push("www.clarity.ms");
    connectSrc.push("www.clarity.ms", "c.clarity.ms");
  }

  const directives: CSPDirectives = {};
  if (scriptSrc.length) directives["script-src"] = scriptSrc;
  if (connectSrc.length) directives["connect-src"] = connectSrc;
  if (imgSrc.length) directives["img-src"] = imgSrc;
  return directives;
}

// ---------------------------------------------------------------------------
// Config parser
// ---------------------------------------------------------------------------

/** Parse .site-config content into a SiteProviders object */
export function parseProviders(configContent: string): SiteProviders {
  const ecommerce = readConfigFromString(configContent, "ECOMMERCE_PROVIDER") as
    | SiteProviders["ecommerce"]
    | undefined;
  const booking = readConfigFromString(configContent, "BOOKING_PROVIDER") as
    | BookingProvider
    | undefined;
  const comments = readConfigFromString(configContent, "COMMENTS_PROVIDER") as
    | SiteProviders["comments"]
    | undefined;
  const turnstileKey = readConfigFromString(configContent, "TURNSTILE_SITE_KEY");
  const podcastVideo = readConfigFromString(configContent, "PODCAST_VIDEO") as
    | SiteProviders["podcastVideo"]
    | undefined;

  const tracking: TrackingPixels = {
    meta: !!readConfigFromString(configContent, "TRACKING_META_PIXEL_ID"),
    ga4: !!readConfigFromString(configContent, "TRACKING_GA4_ID"),
    googleAds: !!readConfigFromString(configContent, "TRACKING_GOOGLE_ADS_ID"),
    linkedin: !!readConfigFromString(configContent, "TRACKING_LINKEDIN_PARTNER_ID"),
    tiktok: !!readConfigFromString(configContent, "TRACKING_TIKTOK_PIXEL_ID"),
    pinterest: !!readConfigFromString(configContent, "TRACKING_PINTEREST_TAG_ID"),
    x: !!readConfigFromString(configContent, "TRACKING_X_PIXEL_ID"),
    clarity: !!readConfigFromString(configContent, "TRACKING_CLARITY_PROJECT_ID"),
  };
  const anyTracking =
    tracking.meta ||
    tracking.ga4 ||
    tracking.googleAds ||
    tracking.linkedin ||
    tracking.tiktok ||
    tracking.pinterest ||
    tracking.x ||
    tracking.clarity;

  return {
    ecommerce,
    booking,
    comments,
    turnstile: !!turnstileKey,
    podcastVideo,
    tracking: anyTracking ? tracking : undefined,
    search: readConfigFromString(configContent, "SEARCH_ENABLED") === "true",
  };
}

// ---------------------------------------------------------------------------
// CSP builder
// ---------------------------------------------------------------------------

/** Merge multiple CSP directive objects into one */
function mergeDirectives(...sources: CSPDirectives[]): CSPDirectives {
  const merged: CSPDirectives = {};
  for (const src of sources) {
    for (const [key, domains] of Object.entries(src)) {
      const k = key as keyof CSPDirectives;
      if (!merged[k]) merged[k] = [];
      merged[k]!.push(...(domains as string[]));
    }
  }
  return merged;
}

/** Every directive the configured providers need, merged. */
function collectProviderDirectives(providers: SiteProviders): CSPDirectives {
  const providerCSPs: CSPDirectives[] = [];

  // Ecommerce provider
  if (providers.ecommerce === "snipcart") {
    providerCSPs.push(buildSnipcartCSP());
  } else if (providers.ecommerce === "shopify") {
    providerCSPs.push(buildShopifyCSP());
  } else if (providers.ecommerce === "polar") {
    providerCSPs.push(buildPolarCSP());
  } else if (providers.ecommerce === "paddle") {
    providerCSPs.push(buildPaddleCSP());
  } else if (providers.ecommerce === "lemonsqueezy") {
    providerCSPs.push(buildLemonSqueezyCSP());
  }
  // stripe = external redirect, no CSP needed

  // Booking provider
  if (providers.booking) {
    providerCSPs.push(buildBookingCSP(providers.booking));
  }

  // Turnstile
  if (providers.turnstile) {
    providerCSPs.push(buildTurnstileCSP());
  }

  // Comments provider
  if (providers.comments === "giscus") {
    providerCSPs.push(buildGiscusCSP());
  }

  // Podcast video embed
  if (providers.podcastVideo === "youtube") {
    providerCSPs.push(buildPodcastYouTubeCSP());
  }

  // Advertising / analytics pixels (Partytown-wrapped)
  if (providers.tracking) {
    providerCSPs.push(buildTrackingCSP(providers.tracking));
  }

  // On-site search (Pagefind)
  if (providers.search) {
    providerCSPs.push(buildSearchCSP());
  }

  return mergeDirectives(...providerCSPs);
}

/**
 * Build a full CSP header string from active providers.
 *
 * Base policy always includes 'self' and Cloudflare Analytics.
 * Provider domains are added only when that provider is configured.
 */
export function buildCSP(providers: SiteProviders): string {
  const extra = collectProviderDirectives(providers);

  const scriptSrc = ["'self'", "static.cloudflareinsights.com", ...(extra["script-src"] ?? [])];
  const styleSrc = ["'self'", "'unsafe-inline'", ...(extra["style-src"] ?? [])];
  const imgSrc = ["'self'", "data:", ...(extra["img-src"] ?? [])];
  const connectSrc = ["'self'", "cloudflareinsights.com", ...(extra["connect-src"] ?? [])];
  const frameSrc = extra["frame-src"] ?? [];

  const parts = [
    `default-src 'self'`,
    `script-src ${scriptSrc.join(" ")}`,
    `style-src ${styleSrc.join(" ")}`,
    `img-src ${imgSrc.join(" ")}`,
    `font-src 'self'`,
    `connect-src ${connectSrc.join(" ")}`,
  ];

  if (frameSrc.length > 0) {
    parts.push(`frame-src ${frameSrc.join(" ")}`);
  }

  parts.push(`frame-ancestors 'none'`, `base-uri 'self'`, `form-action 'self'`);

  return parts.join("; ");
}

// ---------------------------------------------------------------------------
// Allowed scripts builder (for pre-deploy check)
// ---------------------------------------------------------------------------

/**
 * Build the list of allowed script domains for the pre-deploy third-party
 * script scan, based on active providers.
 */
export function buildAllowedScripts(providers: SiteProviders): string[] {
  const scripts = ["cloudflareinsights", "_astro"];

  if (providers.turnstile) {
    scripts.push("challenges.cloudflare.com");
  }

  if (providers.ecommerce === "snipcart") {
    scripts.push("cdn.snipcart.com");
  } else if (providers.ecommerce === "shopify") {
    scripts.push("cdn.shopify.com", "sdks.shopifycdn.com");
  } else if (providers.ecommerce === "polar") {
    scripts.push("cdn.polar.sh");
  } else if (providers.ecommerce === "paddle") {
    scripts.push("cdn.paddle.com", "sandbox-cdn.paddle.com");
  } else if (providers.ecommerce === "lemonsqueezy") {
    scripts.push("assets.lemonsqueezy.com");
  }

  if (providers.booking === "cal") {
    scripts.push("app.cal.com");
  } else if (providers.booking === "calendly") {
    scripts.push("assets.calendly.com");
  }

  if (providers.comments === "giscus") {
    scripts.push("giscus.app");
  }

  if (providers.tracking) {
    if (providers.tracking.meta) {
      scripts.push("connect.facebook.net");
    }
    if (providers.tracking.ga4 || providers.tracking.googleAds) {
      scripts.push("www.googletagmanager.com");
    }
    if (providers.tracking.linkedin) {
      scripts.push("snap.licdn.com");
    }
    if (providers.tracking.tiktok) {
      scripts.push("analytics.tiktok.com");
    }
    if (providers.tracking.pinterest) {
      scripts.push("s.pinimg.com");
    }
    if (providers.tracking.x) {
      scripts.push("static.ads-twitter.com");
    }
    if (providers.tracking.clarity) {
      scripts.push("www.clarity.ms");
    }
  }

  return scripts;
}

// ---------------------------------------------------------------------------
// Full _headers file generator
// ---------------------------------------------------------------------------

/** Generate the complete content for public/_headers */
export function generateHeadersContent(providers: SiteProviders): string {
  const csp = buildCSP(providers);

  return `/*
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()
  Content-Security-Policy: ${csp}
  Cache-Control: public, max-age=0, must-revalidate

/_astro/*
  Cache-Control: public, max-age=31536000, immutable
`;
}

// ---------------------------------------------------------------------------
// In-place sync of an existing public/_headers
// ---------------------------------------------------------------------------

const SYNCED_DIRECTIVES = ["script-src", "style-src", "img-src", "connect-src", "frame-src"] as const;

type SyncedDirective = (typeof SYNCED_DIRECTIVES)[number];

/** Sources added to or removed from each directive by {@link syncHeadersCSP}. */
export type CSPChanges = Partial<Record<SyncedDirective, string[]>>;

/** Result of syncing a `_headers` file against the configured providers. */
export interface HeadersSyncResult {
  content: string;
  added: CSPChanges;
  removed: CSPChanges;
}

/**
 * Every source an optional provider can emit — the set `prune` may remove.
 * Turnstile is left out on purpose: `challenges.cloudflare.com` ships in the
 * base `_headers`, so pruning must never take it away.
 */
function knownProviderDirectives(): CSPDirectives {
  const tracking: TrackingPixels = {
    meta: true,
    ga4: true,
    googleAds: true,
    linkedin: true,
    tiktok: true,
    pinterest: true,
    x: true,
    clarity: true,
  };
  return mergeDirectives(
    buildPolarCSP(),
    buildSnipcartCSP(),
    buildShopifyCSP(),
    buildPaddleCSP(),
    buildLemonSqueezyCSP(),
    buildBookingCSP("cal"),
    buildBookingCSP("calendly"),
    buildGiscusCSP(),
    buildPodcastYouTubeCSP(),
    buildTrackingCSP(tracking),
    buildSearchCSP(),
  );
}

/**
 * Bring the Content-Security-Policy line of an existing `_headers` file in
 * line with the configured providers, without regenerating the file.
 *
 * Sources that are already there are kept — including ones the provider
 * config knows nothing about, such as Worker URLs in `form-action` or the
 * OpenStreetMap embed in `frame-src`. Missing provider domains are appended.
 * With `prune`, domains that belong to a provider which is no longer
 * configured are removed; nothing else is ever removed.
 *
 * @throws Error when the content has no Content-Security-Policy line.
 */
export function syncHeadersCSP(
  headers: string,
  providers: SiteProviders,
  options: { prune?: boolean } = {},
): HeadersSyncResult {
  const linePattern = /^([ \t]*Content-Security-Policy:[ \t]*)(.*)$/m;
  const match = headers.match(linePattern);
  if (!match) throw new Error("No Content-Security-Policy line found");

  const directives = match[2]
    .split(";")
    .map((part) => part.trim().split(/\s+/))
    .filter((tokens) => tokens[0] !== "")
    .map(([name, ...sources]) => ({ name, sources }));

  const required = collectProviderDirectives(providers);
  const known = knownProviderDirectives();
  const added: CSPChanges = {};
  const removed: CSPChanges = {};

  for (const name of SYNCED_DIRECTIVES) {
    const needed = [...new Set(required[name] ?? [])];
    let directive = directives.find((d) => d.name === name);

    if (directive && options.prune) {
      const stale = directive.sources.filter(
        (source) => (known[name] ?? []).includes(source) && !needed.includes(source),
      );
      if (stale.length > 0) {
        removed[name] = stale;
        directive.sources = directive.sources.filter((source) => !stale.includes(source));
      }
    }

    const missing = needed.filter((source) => !directive?.sources.includes(source));
    if (missing.length === 0) continue;
    if (!directive) {
      // An absent directive falls back to default-src 'self'; keep 'self'
      // so adding the directive does not block same-origin content.
      directive = { name, sources: ["'self'"] };
      const anchor = directives.findIndex((d) => d.name === "frame-ancestors");
      directives.splice(anchor === -1 ? directives.length : anchor, 0, directive);
    }
    directive.sources.push(...missing);
    added[name] = missing;
  }

  const policy = directives.map((d) => [d.name, ...d.sources].join(" ")).join("; ");
  return { content: headers.replace(linePattern, () => `${match[1]}${policy}`), added, removed };
}
