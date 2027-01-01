// Newsletter Worker — passes subscribe form entries to the email provider.
// Published by /anglesite:newsletter with: npm run ai-worker -- deploy subscribe
//
// Secrets, set with: npm run ai-worker -- secrets subscribe <file>
//   NEWSLETTER_API_KEY
//   NEWSLETTER_PLATFORM     — "buttondown" | "mailchimp"
//   MAILCHIMP_LIST_ID       — required for mailchimp
//   SITE_DOMAIN             — site domain for CORS validation

import { bindings, defineConfig } from "cf/config";
import { siteConfig } from "../site-config.ts";

export default defineConfig({
  // Publishing stops when the signed-in account is a different one.
  accountId: siteConfig("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: "newsletter-subscribe",
    entrypoint: "../subscribe-worker.js",
    compatibilityDate: "2024-01-01",
    // Workers Logs keep each request's log, so a failure can be found after the
    // fact. Free on the Workers free plan. View at:
    // https://dash.cloudflare.com/?to=/:account/workers/services/view/newsletter-subscribe/production/observability/logs
    observability: { enabled: true, headSamplingRate: 1 },
    env: {
      // Newsletter signups, for /anglesite:stats.
      // Best-effort: the Worker also runs without it.
      ANALYTICS: bindings.analyticsEngineDataset({ name: "anglesite_events" }),
    },
  },
});
