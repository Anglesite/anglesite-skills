// The site's own Worker: serves dist/ and runs worker/site-entry.js in front of
// the pages. Published by /anglesite:deploy (`npm run deploy`).
//
// The name, the account, and the address come from `.site-config`, so there is
// nothing to fill in here for a plain site.
// Reference: https://developers.cloudflare.com/cf/projects/cloudflare-config/

import { bindings, defineConfig, exports, triggers } from "cf/config";
import { siteConfig } from "../site-config.ts";

const domain = siteConfig("SITE_DOMAIN");

export default defineConfig(({ isPreview }) => ({
  // Publishing stops when the signed-in account is a different one.
  accountId: siteConfig("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: siteConfig("CF_PROJECT_NAME") ?? "anglesite-site",
    entrypoint: "../site-entry.js",
    // Change only after you read the list of changes by date:
    // https://developers.cloudflare.com/workers/configuration/compatibility-dates/
    compatibilityDate: "2026-03-17",
    compatibilityFlags: ["global_fetch_strictly_public", "nodejs_compat"],
    assets: {
      // Run worker/site-entry.js in front of every page. Without this, Workers
      // Static Assets serves any path that matches a built file directly and
      // the Worker only sees requests that match nothing — so the membership
      // gate, A/B variant routing, and consent geo injection would never run.
      //
      // The "!" entries are served straight from the asset store and never
      // invoke the Worker: build output, images, fonts, the search index, and
      // static file types. That matters on the free plan — every Worker
      // invocation counts toward the daily request limit, and past it these
      // routes answer 429 instead of falling back to the file. With the
      // exclusions a page view costs one invocation, not one per image.
      // Keep any path the Worker must see (pages, /auth, /micropub, /media,
      // /webmention, /ab/event) out of the "!" list.
      runWorkerFirst: [
        "/*",
        "!/_astro/*", "!/images/*", "!/fonts/*", "!/pagefind/*",
        "!/*.css", "!/*.js",
        "!/*.png", "!/*.jpg", "!/*.jpeg", "!/*.gif", "!/*.webp", "!/*.avif", "!/*.svg", "!/*.ico",
        "!/*.woff", "!/*.woff2",
      ],
    },
    observability: { enabled: true },
    env: {
      ASSETS: bindings.assets(),

      // The site's own origin (e.g. https://example.com). @dwk/webmention needs
      // it as its baseUrl at construction, where no request URL is available
      // (the queue consumer runs off-request).
      SITE_URL: bindings.text(domain ? `https://${domain}` : ""),

      // A/B experiments — /anglesite:experiment creates the KV namespace, then
      // uncomments both lines and fills in the id. EXPERIMENTS holds the active
      // experiment config (key `active-experiments`, published from
      // experiments.json); ANALYTICS receives impressions and conversions in
      // the shared `anglesite_events` dataset, which Cloudflare creates on
      // first write.
      // EXPERIMENTS: bindings.kv({ id: "REPLACE_WITH_EXPERIMENTS_KV_ID" }),
      // ANALYTICS: bindings.analyticsEngineDataset({ name: "anglesite_events" }),

      // IndieWeb — /anglesite:indieweb creates each resource, then uncomments
      // its line and fills in the id. site-entry.js serves an endpoint only
      // when its binding is here. WEBMENTION_INBOX is the D1 binding that
      // @dwk/webmention reads its inbox from.
      // AUTH_DB: bindings.d1({ name: "indieauth", id: "REPLACE_WITH_INDIEWEB_AUTH_DB_ID" }),
      // MICROPUB_DB: bindings.d1({ name: "micropub", id: "REPLACE_WITH_INDIEWEB_MICROPUB_DB_ID" }),
      // WEBMENTION_INBOX: bindings.d1({ name: "webmention", id: "REPLACE_WITH_INDIEWEB_WEBMENTION_DB_ID" }),
      // OWNER_AUTH_DB: bindings.d1({ name: "owner-auth", id: "REPLACE_WITH_INDIEWEB_OWNER_AUTH_DB_ID" }),
      // MEDIA: bindings.r2({ name: "micropub-media" }),
      // WEBMENTION_QUEUE: bindings.queue({ name: "webmention-queue" }),
    },
    exports: {
      // Passkey sign-in for the owner (IndieAuth). Needs no setup: Cloudflare
      // creates the storage on the first publish. Never remove this line from a
      // published site — it holds the owner's passkeys.
      WebAuthnObject: exports.durableObject({ storage: "sqlite" }),
    },
    // A review copy (`npm run ai-preview`) runs nothing on a schedule.
    triggers: isPreview
      ? []
      : [
          triggers.scheduled({ schedule: "0 */6 * * *" }),
          // IndieWeb webmentions: uncomment together with WEBMENTION_QUEUE.
          // triggers.queue({ name: "webmention-queue", maxBatchSize: 10, maxRetries: 3 }),
        ],
  },
}));
